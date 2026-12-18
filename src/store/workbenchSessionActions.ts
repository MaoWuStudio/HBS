// SPDX-License-Identifier: MPL-2.0
/** Connection and session lifecycle actions. */

import { create } from 'zustand';
import { createTranslator, detectAppLocale } from '@shared/i18n/core'
import {
  deriveWorkspacePreferenceMetadata,
  resolveBoundWorkspaceFromMetadata,
  resolveWorkspacePreferenceFromMetadata,
} from '@/features/workspace/workspaceDisplayNames'
import { deriveChatSessionTaskDescription, deriveChatSessionTitle, isEmptyDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import {
  getSessionParentSessionId,
  isUserFacingSession,
} from '@/features/sessions/sessionVisibility'
import {
  getCapturedConversationContextFromMessage,
  isConversationContextMetadata,
  shouldUseCapturedConversationContextForMessageRole,
  stripCapturedConversationContextFromMetadata,
} from '@/features/chat/context/conversationContext'
import { DEEPSEEK_FALLBACK_MODEL } from '@shared/providers/providerDefaults'
import {
  readSessionProvisionalMetadata,
  type AbortProvisionalSessionResult,
  type ProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import {
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import {
  readSessionExecutionRoute,
  resolveSessionExecutionRoute,
  writeSessionExecutionRouteMetadata,
} from '@shared/runtime/sessionExecutionRoute'
import { isChatModelSource } from '@/features/chat/models/chatModelSourcePolicy'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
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
import type { WorkbenchStoreGet, WorkbenchStoreRuntime, WorkbenchStoreSet } from './workbenchStoreRuntime'
import { persistRendererSessionMetadataPatch } from './sessionMetadataPatch'
import { mergeAuthoritativeSessionHistoryPageMessages, retireRecoveredSessionStreams } from '@/features/chat/history/sessionRecoveryProjection'
import { mergeSessionIndexEntry, retainOnlyActiveSessionMetadata } from './sessionIndexMetadataHydration'
import { compactRendererSessionIndexEntry } from '@shared/chat/sessionIndexProjection'

type SessionSortTime = (session: SessionInfo) => number

/** Most Host updates carry one session. Preserve the order and identities of its peers. */
function mergeSingleSessionIndexDelta(
  sessions: SessionInfo[],
  delta: SessionInfo,
  activeSessionId: string | null,
  sortTime: SessionSortTime,
): SessionInfo[] | undefined {
  const ids = new Set<string>()
  let previousTime = Infinity
  let previousIndex = -1
  for (const [index, session] of sessions.entries()) {
    const time = sortTime(session)
    if (ids.has(session.id) || !Number.isFinite(time) || time > previousTime) return
    ids.add(session.id)
    previousTime = time
    if (session.id === delta.id) previousIndex = index
    else if (session.id !== activeSessionId && (session.metadata !== undefined || session.agentConfig !== undefined)) return
  }

  const previous = sessions[previousIndex]
  const merged = mergeSessionIndexEntry(previous, delta)
  const nextSession = delta.id === activeSessionId ? merged : compactRendererSessionIndexEntry(merged)
  const time = sortTime(nextSession)
  if (!Number.isFinite(time)) return
  if (previous) {
    const fields = Object.keys(previous) as (keyof SessionInfo)[]
    if (fields.length === Object.keys(nextSession).length && fields.every(field => (
      Object.hasOwn(nextSession, field) && Object.is(previous[field], nextSession[field])
    ))) return sessions
  }

  const next = [...sessions]
  if (previous && sortTime(previous) === time) {
    next[previousIndex] = nextSession
    return next
  }
  if (previous) next.splice(previousIndex, 1)
  // Match the stable full sort: an existing row keeps its old order relative
  // to peers at the new timestamp. A freshly appended row follows its peers.
  let lower = 0
  let upper = next.length
  while (lower < upper) {
    const middle = (lower + upper) >>> 1
    const otherTime = sortTime(next[middle]!)
    if (otherTime > time || (otherTime === time && (previousIndex < 0 || middle < previousIndex))) lower = middle + 1
    else upper = middle
  }
  next.splice(lower, 0, nextSession)
  return next
}

export function createWorkbenchSessionActions(
  set: WorkbenchStoreSet,
  get: WorkbenchStoreGet,
  runtime: WorkbenchStoreRuntime,
): Partial<WorkbenchActions> {
  const {
    getWb,
    detectStoreLocale,
    storeT,
    DEFAULT_SESSION_TITLE,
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
    resolveSelectedModelOption,
    syncCliModelAvailability,
    resolveEffectiveWorkspace,
    defaultModels,
    MESSAGE_PROJECTION_SYNC_DELAY_MS,
    MESSAGE_PROJECTION_IDLE_TIMEOUT_MS,
    ACTIVE_VIEW_METADATA_IDLE_TIMEOUT_MS,
    OLDER_MESSAGE_PAGE_SIZE,
    initialState,
    uid,
  } = workbenchStorePersistence
  const {
    invalidateSessionSelectionRequests,
    maintainSessionMessageCache,
    sessionMessageCacheUpdate,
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
    flushDeferredActiveViewMetadata,
    scheduleDeferredActiveViewMetadata,
  } = runtime
  const sessionRemovalPromises = new Map<string, Promise<void>>()

  const pendingArchives = new Map<string, Promise<void>>()
  const applyArchiveChanges: WorkbenchActions['changeSessionArchives'] = async request => {
    const result = await window.workbench.changeSessionArchives(request)
    if (!result.changedIds.length) return result
    const archivedAt = request.operation === 'restore' ? null : result.changedAt
    const ids = new Set(result.changedIds)
    const restoredById = new Map(result.restoredSessions.map(session => [session.id, session]))
    const recoveries = (result.recoveredHistories ?? []).filter(commit =>
      commit.historyRevision >= (get().messageHistoryBySession[commit.sessionId]?.historyRevision ?? -1))
    if (recoveries.length) {
      retireRecoveredSessionStreams(recoveries.map(commit => commit.sessionId))
      for (const commit of recoveries) runtime.invalidateSessionMessagePageRequests(commit.sessionId)
    }
    set(state => {
      const sessions = state.sessions.map(session => {
        const restored = restoredById.get(session.id)
        restoredById.delete(session.id)
        if (!ids.has(session.id)) return session
        const base = restored ? { ...session, ...restored } : session
        const next = withSessionArchiveState(base, archivedAt, request.operation === 'auto' ? 'auto' : 'manual')
        return archivedAt === null ? { ...next, updatedAt: Math.max(base.updatedAt, result.changedAt) } : next
      })
      sessions.push(...restoredById.values())
      if (archivedAt === null) sessions.sort((a, b) => getSessionListSortTimestamp(b) - getSessionListSortTimestamp(a))
      const target = request.operation === 'archive' && request.entries.length === 1 && archivedAt !== null
        ? sessions.find(session => session.id === request.entries[0]?.sessionId) : undefined
      const historyUpdate: Partial<Pick<WorkbenchState, 'messages' | 'messagesBySession' | 'messageHistoryBySession'>> = {}
      for (const { sessionId, messagePage } of recoveries) {
        const active = state.currentSessionId === sessionId
        // A restored, unopened session will read its first page on selection.
        if (!active && !state.messagesBySession[sessionId] && !state.messageHistoryBySession[sessionId]) continue
        const messages = mergeAuthoritativeSessionHistoryPageMessages(active ? state.messages : state.messagesBySession[sessionId] ?? [],
          messagePage.messages, messagePage)
        historyUpdate.messagesBySession ??= { ...state.messagesBySession }
        historyUpdate.messageHistoryBySession ??= { ...state.messageHistoryBySession }
        historyUpdate.messagesBySession[sessionId] = messages
        historyUpdate.messageHistoryBySession[sessionId] = workbenchStorePersistence.createMessageHistoryPageState(messages, messagePage.hasMore, messagePage)
        if (active) historyUpdate.messages = messages
      }
      return {
        sessions, ...historyUpdate,
        ...sessionMessageCacheUpdate({ ...state, sessions, ...historyUpdate }),
        ...(target && archivedAt !== null ? { toasts: [...state.toasts, {
          id: uid(), type: 'success' as const, duration: 0, message: storeT()('chatSidebar.archived', { title: target.title }),
          undoArchive: { sessionId: target.id, archivedAt },
        }] } : {}),
      }
    })
    const current = get().currentSessionId
    if (current && recoveries.some(commit => commit.sessionId === current)) scheduleCurrentSessionProjectionSync(current)
    return result
  }

  return {
    // -- 连接 --
    updateConnectionStatus: (status) => set({ connectionStatus: status }),
    updateReconnectAttempt: (attempt) => set({ reconnectAttempt: attempt }),

    // -- 会话 --
    beginDraftSession: async (options) => {
      invalidateSessionSelectionRequests()
      const initial = get()
      const initialSession = initial.currentSessionId
        ? initial.sessions.find((session) => session.id === initial.currentSessionId) ?? null
        : null
      const initialMessages = initial.currentSessionId
        ? initial.messages.length > 0
          ? initial.messages
          : initial.messagesBySession[initial.currentSessionId] ?? []
        : []
      const emptyPlaceholder = initialSession
        && isEmptyDraftSession(initialSession, initialMessages, DEFAULT_SESSION_TITLE)
        ? initialSession
        : null

      const emptyPlaceholderProvisional = emptyPlaceholder
        ? readSessionProvisionalMetadata(emptyPlaceholder)
        : null

      if (emptyPlaceholder && emptyPlaceholderProvisional) {
        try {
          const wb = getWb()
          const abort = wb?.abortProvisionalSession
          if (!abort) throw new Error('Provisional session cleanup bridge is unavailable.')
          const result = await abort({
            sessionId: emptyPlaceholder.id,
            ownerToken: emptyPlaceholderProvisional.ownerToken,
          })
          if (!result.aborted && result.reason !== 'missing') {
            throw new Error(`Empty conversation was retained because it is now ${result.reason}.`)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.error('[Store] Failed to discard empty conversation before opening a draft:', error)
          get().addToast({
            message: storeT()('chatSidebar.newChatFailed', { message }),
            type: 'error',
            duration: 5000,
          })
          return false
        }
      }

      let detachedCurrentSession = false

      set((s) => {
        let updatedCache = { ...s.messagesBySession }
        if (s.currentSessionId && s.messages.length > 0) {
          updatedCache[s.currentSessionId] = s.messages
        }

        let nextSessions = s.sessions
        let nextSessionWorktrees = s.sessionWorktrees
        let nextMessageHistory = s.messageHistoryBySession

        const currentSession = s.currentSessionId
          ? s.sessions.find((session) => session.id === s.currentSessionId) ?? null
          : null
        const currentMessages = s.currentSessionId
          ? (updatedCache[s.currentSessionId] ?? [])
          : []
        const shouldDropEmptyPlaceholder =
          !!currentSession
          && isEmptyDraftSession(currentSession, currentMessages, DEFAULT_SESSION_TITLE)
          && Boolean(readSessionProvisionalMetadata(currentSession))

        if (emptyPlaceholder && emptyPlaceholderProvisional && s.currentSessionId !== emptyPlaceholder.id) {
          const { [emptyPlaceholder.id]: _removedCache, ...remainingCache } = updatedCache
          const { [emptyPlaceholder.id]: _removedHistory, ...remainingHistory } = nextMessageHistory
          const { [emptyPlaceholder.id]: _removedWorktree, ...remainingWorktrees } = nextSessionWorktrees
          return {
            sessions: s.sessions.filter((session) => session.id !== emptyPlaceholder.id),
            messagesBySession: remainingCache,
            messageHistoryBySession: remainingHistory,
            sessionWorktrees: remainingWorktrees,
          }
        }

        if (shouldDropEmptyPlaceholder && currentSession) {
          nextSessions = s.sessions.filter((session) => session.id !== currentSession.id)
          const { [currentSession.id]: _removedCache, ...remainingCache } = updatedCache
          updatedCache = remainingCache
          const { [currentSession.id]: _removedHistory, ...remainingHistory } = nextMessageHistory
          nextMessageHistory = remainingHistory
          const { [currentSession.id]: _removedWorktree, ...remainingWorktrees } = s.sessionWorktrees
          nextSessionWorktrees = remainingWorktrees
        }

        const resolvedCurrentModel = resolveSelectedModelOption(
          s.availableModels,
          s.selectedModel,
          s.selectedBackendType,
        )
        const nextChatModel = resolvedCurrentModel?.available && isChatModelSource(resolvedCurrentModel)
          ? resolvedCurrentModel
          : defaultModels[0]

        detachedCurrentSession = true
        return {
          sessions: retainOnlyActiveSessionMetadata(nextSessions, null),
          currentSessionId: null,
          messages: [],
          messagesBySession: updatedCache,
          messageHistoryBySession: nextMessageHistory,
          sessionWorktrees: nextSessionWorktrees,
          selectedModel: nextChatModel.id,
          selectedBackendType: nextChatModel.backendType,
          ...createSessionScopedResetState(),
          activeView: options?.preserveActiveView ? s.activeView : 'chat',
          sessionFocus: { path: null },
          chatMessageFocus: { messageId: null },
          filesWorksurface: { selectedPath: null },
          diffWorksurface: { selectedPath: null },
        }
      })

      maintainSessionMessageCache()

      if (detachedCurrentSession && (!initialSession || isUserFacingSession(initialSession))) {
        persistLastSessionId(null)
      }
      return detachedCurrentSession
    },

    setSession: (sessionId, options) => {
      invalidateSessionSelectionRequests()
      const selected = get().sessions.find(session => session.id === sessionId)
      if (selected && isUserFacingSession(selected)) persistLastSessionId(sessionId)
        set((s) => {
          const nextSession = s.sessions.find((session) => session.id === sessionId)
          const recovered = deriveRecoveredWorksurfaceState(nextSession?.metadata)
          const recoveredExecution = deriveRecoveredExecutionSelection(
            nextSession?.metadata,
            nextSession?.backendType,
            s.availableModels,
            s.selectedModel,
            s.selectedBackendType,
          )
          const recoveredInteraction = deriveRecoveredInteractionPreferences(nextSession?.metadata, {
            thinkingTier: s.thinkingTier,
            thinkingDisplayMode: s.thinkingDisplayMode,
          })
          const recoveredWorkspace = deriveRecoveredWorkspacePreferences(nextSession?.metadata, s.workspaces, {
            currentWorkspace: s.currentWorkspace,
            useWorktree: s.useWorktree,
            execEnvironment: s.execEnvironment,
          })
          const recoveredMountedPlan = deriveSessionMountedPlanFromMetadata(nextSession?.metadata)
          // 保存当前会话的消息到缓存
          const updatedCache = { ...s.messagesBySession }
        if (s.currentSessionId && s.messages.length > 0) {
          updatedCache[s.currentSessionId] = s.messages
        }
        // 恢复目标会话的消息（如有缓存）
        const restoredMessages = updatedCache[sessionId] ?? []
          return {
            sessions: retainOnlyActiveSessionMetadata(s.sessions, sessionId),
            currentSessionId: sessionId,
            messages: restoredMessages,
            messagesBySession: updatedCache,
            ...createSessionScopedResetState(),
            currentPlan: recoveredMountedPlan,
            activeView: options?.preserveActiveView ? s.activeView : recovered.activeView,
            selectedModel: recoveredExecution.selectedModel,
            selectedBackendType: recoveredExecution.selectedBackendType,
            thinkingTier: recoveredInteraction.thinkingTier,
            thinkingDisplayMode: recoveredInteraction.thinkingDisplayMode,
            currentWorkspace: recoveredWorkspace.currentWorkspace,
            preferredWorkspaceCollectionId: recoveredWorkspace.preferredWorkspaceCollectionId,
            useWorktree: recoveredWorkspace.useWorktree,
            execEnvironment: recoveredWorkspace.execEnvironment,
            sessionFocus: recovered.sessionFocus,
            chatMessageFocus: recovered.chatMessageFocus,
            filesWorksurface: recovered.filesWorksurface,
            diffWorksurface: recovered.diffWorksurface,
          }
        })
      maintainSessionMessageCache({ touchSessionId: sessionId })
      },

    setSessions: (sessions) => {
      set((state) => ({
        sessions: retainOnlyActiveSessionMetadata(sessions, state.currentSessionId),
      }))
      maintainSessionMessageCache({
        validSessionIds: sessions.map((session) => session.id),
      })
    },

    mergeSessionIndex: (sessions) => {
      const incoming = sessions.filter((session) => session.id)
      if (incoming.length === 0) {
        return
      }
      set((state) => {
        if (incoming.length === 1) {
          const updated = mergeSingleSessionIndexDelta(state.sessions, incoming[0]!, state.currentSessionId, getSessionListSortTimestamp)
          if (updated) return updated === state.sessions ? state : { sessions: updated }
        }
        const byId = new Map(state.sessions.map((session) => [session.id, session]))
        for (const session of incoming) {
          byId.set(session.id, mergeSessionIndexEntry(byId.get(session.id), session))
        }
        return {
          sessions: retainOnlyActiveSessionMetadata(
            [...byId.values()].sort((left, right) =>
              getSessionListSortTimestamp(right) - getSessionListSortTimestamp(left),
            ),
            state.currentSessionId,
          ),
        }
      })
      maintainSessionMessageCache()
    },

    addSession: async (draft, options) => {
      const state = get()
      const sessionMetadataRecord = (draft.metadata as Record<string, unknown> | null) ?? null
      const preferredWorkspace = resolveWorkspaceFromMetadataRecord(
        sessionMetadataRecord,
        state.workspaces,
        state.currentWorkspace,
      )
      const workspacePreference = deriveWorkspacePreferenceMetadata(preferredWorkspace, state.workspaces)
      const preferredBackendType = draft.metadata?.preferredBackendType
        ?? draft.backendType
        ?? state.selectedBackendType
      const requestedPreferredModelId = draft.metadata?.preferredModelId
        ?? draft.model
        ?? state.selectedModel
      const preferredModelOption = resolveSelectedModelOption(
        state.availableModels,
        String(requestedPreferredModelId),
        normalizeBackendType(preferredBackendType) ?? undefined,
      )
      const preferredApiProvider = normalizeBackendType(preferredBackendType) === 'native_agent'
        ? getMetadataString(sessionMetadataRecord, 'preferredApiProvider')
          ?? preferredModelOption?.providerId
        : undefined
      const nextMetadata = {
        ...(draft.metadata ?? {}),
        preferredModelId: preferredModelOption?.id ?? requestedPreferredModelId,
        preferredBackendType,
        ...(preferredApiProvider ? { preferredApiProvider } : {}),
        preferredThinkingTier: draft.metadata?.preferredThinkingTier ?? state.thinkingTier,
        preferredThinkingDisplayMode: draft.metadata?.preferredThinkingDisplayMode ?? state.thinkingDisplayMode,
        preferredWorkspaceId: getMetadataString(sessionMetadataRecord, 'preferredWorkspaceId')
          ?? workspacePreference.preferredWorkspaceId,
        preferredWorkspaceCollectionId: Object.prototype.hasOwnProperty.call(sessionMetadataRecord ?? {}, 'preferredWorkspaceCollectionId')
          ? getMetadataString(sessionMetadataRecord, 'preferredWorkspaceCollectionId')
          : preferredWorkspace?.id === state.currentWorkspace?.id ? state.preferredWorkspaceCollectionId : null,
        preferredWorkspacePath: getMetadataString(sessionMetadataRecord, 'preferredWorkspacePath')
          ?? workspacePreference.preferredWorkspacePath,
        preferredProjectPath: getMetadataString(sessionMetadataRecord, 'preferredProjectPath')
          ?? workspacePreference.preferredProjectPath,
        preferredUseWorktree: draft.metadata?.preferredUseWorktree ?? state.useWorktree,
        preferredExecEnvironment: draft.metadata?.preferredExecEnvironment ?? state.execEnvironment,
      }
      if (!preferredApiProvider) {
        delete (nextMetadata as Record<string, unknown>).preferredApiProvider
      }
      const createSession = getWb()?.createSession
      if (!createSession) {
        throw new Error('Durable session bridge is unavailable.')
      }
      const created = await createSession({
        title: draft.title,
        initialMetadata: toSessionMetadata({ ...draft, metadata: nextMetadata }) ?? undefined,
        provisional: options?.provisional === true,
      })
      const provisionalDraft: ProvisionalSessionMetadata | undefined = created.provisional
        ? {
            schemaVersion: 1,
            kind: 'empty_chat_draft',
            ownerToken: created.provisionalOwnerToken,
            createdAt: created.createdAt,
          }
        : undefined
      const nextSession: SessionInfo = {
        ...draft,
        id: created.id,
        title: created.title,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        lastMessageAt: created.createdAt,
        messageCount: 0,
        model: draft.model ?? String(nextMetadata.preferredModelId),
        backendType: (normalizeBackendType(nextMetadata.preferredBackendType) ?? state.selectedBackendType) as SessionInfo['backendType'],
        ...(provisionalDraft ? { provisionalDraft } : {}),
        metadata: created.metadata,
      }
      set((s) => ({
        sessions: [...s.sessions, nextSession],
      }))
      return {
        session: nextSession,
        ...(created.provisional
          ? { provisionalOwnerToken: created.provisionalOwnerToken }
          : {}),
      }
    },

    abortProvisionalSession: async (sessionId, ownerToken) => {
      const normalizedSessionId = sessionId.trim()
      const normalizedOwnerToken = ownerToken.trim()
      if (!normalizedSessionId || !normalizedOwnerToken) {
        throw new Error('Provisional session cleanup identity is invalid.')
      }

      const canDiscardLocalSession = (state: ReturnType<typeof get>) => {
        const target = state.sessions.find((session) => session.id === normalizedSessionId)
        if (!target) return true
        const provisional = readSessionProvisionalMetadata(target)
        if (provisional?.ownerToken !== normalizedOwnerToken) return false
        const targetMessages = state.currentSessionId === normalizedSessionId
          ? state.messages
          : state.messagesBySession[normalizedSessionId] ?? []
        return target.messageCount === 0 && targetMessages.length === 0
      }

      if (!canDiscardLocalSession(get())) {
        const target = get().sessions.find((session) => session.id === normalizedSessionId)
        if (target && target.messageCount > 0) return { aborted: false, reason: 'adopted' }
        const provisional = readSessionProvisionalMetadata(target)
        return provisional?.ownerToken === normalizedOwnerToken
          ? { aborted: false, reason: 'adopted' }
          : { aborted: false, reason: 'token_mismatch' }
      }

      const abortProvisionalSession = getWb()?.abortProvisionalSession
      if (!abortProvisionalSession) {
        throw new Error('Provisional session cleanup bridge is unavailable.')
      }
      const result: AbortProvisionalSessionResult = await abortProvisionalSession({
        sessionId: normalizedSessionId,
        ownerToken: normalizedOwnerToken,
      })
      if (!result.aborted && result.reason !== 'missing') {
        return result
      }

      let removedCurrentSession = false
      set((state) => {
        if (!canDiscardLocalSession(state)) return {}
        const targetExists = state.sessions.some((session) => session.id === normalizedSessionId)
        const currentMatches = state.currentSessionId === normalizedSessionId
        if (!targetExists && !currentMatches) return {}
        removedCurrentSession = currentMatches
        const { [normalizedSessionId]: _removedMessages, ...remainingMessages } = state.messagesBySession
        const { [normalizedSessionId]: _removedHistory, ...remainingHistory } = state.messageHistoryBySession
        const { [normalizedSessionId]: _removedWorktree, ...remainingWorktrees } = state.sessionWorktrees
        return {
          sessions: state.sessions.filter((session) => session.id !== normalizedSessionId),
          messagesBySession: remainingMessages,
          messageHistoryBySession: remainingHistory,
          sessionWorktrees: remainingWorktrees,
          ...(state.workbenchPanel.sessionId === normalizedSessionId
            ? { workbenchPanel: { ...state.workbenchPanel, sessionId: null } }
            : {}),
          ...(currentMatches
            ? {
                currentSessionId: null,
                messages: [],
                ...createSessionScopedResetState(),
                activeView: state.activeView,
                sessionFocus: { path: null },
                chatMessageFocus: { messageId: null },
                filesWorksurface: { selectedPath: null },
                diffWorksurface: { selectedPath: null },
              }
            : {}),
        }
      })
      maintainSessionMessageCache({ forgetSessionIds: [normalizedSessionId] })
      if (removedCurrentSession) {
        persistLastSessionId(null)
      }
      return result
    },

    removeSession: (sessionId) => {
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) {
        return Promise.reject(new Error('Session id is required.'))
      }

      const pendingRemoval = sessionRemovalPromises.get(normalizedSessionId)
      if (pendingRemoval) {
        return pendingRemoval
      }

      const removal = (async () => {
        if (!get().sessions.some((session) => session.id === normalizedSessionId)) {
          return
        }

        const trashSession = getWb()?.trashSession
        if (!trashSession) {
          throw new Error('Trash service is unavailable. The conversation was not deleted.')
        }

        // Main owns generation cancellation and the durable Trash transition.
        // Renderer state is committed only after that transition succeeds.
        await trashSession({ sessionId: normalizedSessionId })

        const currentState = get()
        const sessions = currentState.sessions.filter((sess) => sess.id !== normalizedSessionId)
        const needSwitch = currentState.currentSessionId === normalizedSessionId
        const { [normalizedSessionId]: _removed, ...remainingCache } = currentState.messagesBySession
        const { [normalizedSessionId]: _removedHistory, ...remainingMessageHistory } = currentState.messageHistoryBySession
        const { [normalizedSessionId]: _removedWorktree, ...remainingSessionWorktrees } = currentState.sessionWorktrees
        const selectableSessions = getDefaultSelectableSessions(sessions)
        const nextSessionId = selectableSessions.length > 0 ? selectableSessions[selectableSessions.length - 1].id : null

        set({
          sessions: retainOnlyActiveSessionMetadata(
            sessions,
            needSwitch ? null : currentState.currentSessionId,
          ),
          messagesBySession: remainingCache,
          messageHistoryBySession: remainingMessageHistory,
          sessionWorktrees: remainingSessionWorktrees,
          ...(needSwitch
            ? {
                currentSessionId: null,
                messages: [],
                ...createSessionScopedResetState(),
                activeView: currentState.activeView,
                sessionFocus: { path: null },
                chatMessageFocus: { messageId: null },
                filesWorksurface: { selectedPath: null },
                diffWorksurface: { selectedPath: null },
              }
            : {}),
        })
        maintainSessionMessageCache({
          forgetSessionIds: [normalizedSessionId],
          validSessionIds: sessions.map((session) => session.id),
        })
        if (needSwitch) {
          if (nextSessionId) {
            await get().switchSession(nextSessionId)
          } else {
            persistLastSessionId(null)
          }
        }
      })()

      sessionRemovalPromises.set(normalizedSessionId, removal)
      void removal.finally(() => {
        if (sessionRemovalPromises.get(normalizedSessionId) === removal) {
          sessionRemovalPromises.delete(normalizedSessionId)
        }
      }).catch(() => undefined)
      return removal
    },

    setSessionPinned: async (sessionId, pinned) => {
      const target = get().sessions.find((session) => session.id === sessionId)
      if (!target) return
      await persistRendererSessionMetadataPatch({ returnMetadata: false, sessionId, previous: { pinned: target.pinned }, next: { pinned } })
      set((state) => ({ sessions: state.sessions.map((session) => session.id === sessionId
        ? { ...session, pinned, ...(session.metadata ? { metadata: { ...session.metadata, pinned } } : {}) }
        : session) }))
    },

    changeSessionArchives: request => {
      // A late batch receipt must not reapply an earlier state after a later
      // user action on the same session. Disjoint batches can proceed together.
      const ids = new Set(request.entries.map(entry => entry.sessionId))
      const previous = new Set([...ids].flatMap(id => pendingArchives.get(id) ?? []))
      const result = previous.size ? Promise.all(previous).then(() => applyArchiveChanges(request)) : applyArchiveChanges(request)
      const done = result.then(() => {}, () => {})
      for (const id of ids) pendingArchives.set(id, done)
      void done.then(() => {
        for (const id of ids) if (pendingArchives.get(id) === done) pendingArchives.delete(id)
      })
      return result
    },

    archiveSession: async sessionId => {
      const target = get().sessions.find(session => session.id === sessionId)
      if (!target || isSessionArchived(target)) return
      const result = await get().changeSessionArchives({ operation: 'archive', entries: [{ sessionId }] })
      if (result.failures[0]) throw new Error(result.failures[0].message)
    },

    unarchiveSession: async (sessionId, expectedArchivedAt) => {
      const target = get().sessions.find(session => session.id === sessionId)
      if (!target || !isSessionArchived(target)) return
      const entry = expectedArchivedAt === undefined ? { sessionId } : { sessionId, expectedArchivedAt }
      const result = await get().changeSessionArchives({ operation: 'restore', entries: [entry] })
      if (result.failures[0]) throw new Error(result.failures[0].message)
    },

    renameSession: async (sessionId, title) => {
      if (!get().sessions.some((session) => session.id === sessionId)) return
      const renameSession = getWb()?.renameSession
      if (!renameSession) throw new Error('Session persistence bridge is unavailable.')
      const result = await renameSession({ sessionId, title })
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId
            ? { ...sess, title: result.title, updatedAt: result.updatedAt }
            : sess,
        ),
      }))
    },

    finalizeDraftSession: async (sessionId, input) => {
      const currentSession = get().sessions.find((session) => session.id === sessionId)
      if (!currentSession) return

      const title = input.title.trim() || currentSession.title
      const taskDescription = deriveChatSessionTaskDescription(input.taskDescription)
      const finalizeSessionDraft = getWb()?.finalizeSessionDraft
      if (!finalizeSessionDraft) throw new Error('Draft persistence bridge is unavailable.')
      const result = await finalizeSessionDraft({
        sessionId,
        provisionalOwnerToken: input.provisionalOwnerToken,
        title,
        taskDescription,
      })
      set((state) => ({
        sessions: state.sessions.map((session) => {
          if (session.id !== sessionId) return session
          // A history commit may have reached the index before this IPC
          // receipt. Its title and settings already describe the live chat.
          if (session.messageCount > 0) return session
          const { provisionalDraft: _clearedProvisional, ...restSession } = session
          return {
            ...restSession,
            title: result.title,
            updatedAt: result.updatedAt,
            ...(result.taskDescription ? { taskDescription: result.taskDescription } : {}),
            metadata: result.metadata,
          }
        }),
      }))
    },

    applyCurrentExecutionProfileToSession: (sessionId) => {
      const state = get()
      const targetSession = state.sessions.find((session) => session.id === sessionId)
      if (!targetSession) {
        return
      }

      const workspacePreference = deriveWorkspacePreferenceMetadata(state.currentWorkspace, state.workspaces)

      const nextAgentConfig = targetSession.agentConfig
        ? {
            ...targetSession.agentConfig,
            model: state.selectedModel,
            backendType: state.selectedBackendType,
          }
        : undefined
      const nextMetadata = {
        ...(targetSession.metadata ?? {}),
        preferredModelId: state.selectedModel,
        preferredBackendType: state.selectedBackendType,
        preferredThinkingTier: state.thinkingTier,
        preferredThinkingDisplayMode: state.thinkingDisplayMode,
        preferredWorkspaceId: workspacePreference.preferredWorkspaceId,
        preferredWorkspaceCollectionId: state.preferredWorkspaceCollectionId,
        preferredWorkspacePath: workspacePreference.preferredWorkspacePath,
        preferredProjectPath: workspacePreference.preferredProjectPath,
        preferredUseWorktree: state.useWorktree,
        preferredExecEnvironment: state.execEnvironment,
        ...((targetSession.metadata?.agentConfig && typeof targetSession.metadata.agentConfig === 'object')
          ? {
              agentConfig: {
                ...(targetSession.metadata.agentConfig as Record<string, unknown>),
                model: state.selectedModel,
                backendType: state.selectedBackendType,
              },
            }
          : {}),
      }

      set((current) => ({
        sessions: current.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                model: state.selectedModel,
                backendType: state.selectedBackendType,
                ...(nextAgentConfig ? { agentConfig: nextAgentConfig } : {}),
                metadata: nextMetadata,
              }
            : session,
        ),
      }))

      void persistRendererSessionMetadataPatch({
        returnMetadata: false,
        sessionId,
        previous: targetSession.metadata,
        next: nextMetadata,
        touchUpdatedAt: true,
      }).catch((error) => console.warn('[Store] Failed to persist execution profile:', error))
    },
    updateSessionExecutionProfile: (sessionId, profile) => {
      const state = get()
      const targetSession = state.sessions.find((session) => session.id === sessionId)
      if (!targetSession) {
        return
      }

      const hasOwn = <K extends string>(key: K) => Object.prototype.hasOwnProperty.call(profile, key)
      const explicitBackendType = hasOwn('backendType')
        ? normalizeBackendType(profile.backendType)
        : undefined
      const currentBackendType = normalizeBackendType(targetSession.metadata?.preferredBackendType ?? targetSession.backendType)
      const nextBackendType = explicitBackendType === undefined
        ? (currentBackendType ?? state.selectedBackendType)
        : explicitBackendType

      const explicitModelId = hasOwn('modelId')
        ? (typeof profile.modelId === 'string' && profile.modelId.trim().length > 0 ? profile.modelId : null)
        : undefined
      const currentModelId = typeof targetSession.metadata?.preferredModelId === 'string'
        ? targetSession.metadata.preferredModelId
        : targetSession.model ?? null
      const currentModelOption = currentModelId
        ? resolveSelectedModelOption(state.availableModels, currentModelId, nextBackendType ?? undefined)
        : undefined
      const fallbackModelForBackend = nextBackendType
        ? state.availableModels.find((option) => option.backendType === nextBackendType)?.id ?? null
        : null
      const nextModelId = explicitModelId === undefined
        ? (
            explicitBackendType === null
              ? null
              : currentModelOption && (!nextBackendType || currentModelOption.backendType === nextBackendType)
              ? currentModelOption.id
              : fallbackModelForBackend
          )
        : explicitModelId

      const currentWorkspace = resolveWorkspaceFromMetadataRecord(
        (targetSession.metadata as Record<string, unknown> | null) ?? null,
        state.workspaces,
        state.currentWorkspace,
      )
      const currentWorkspaceId = currentWorkspace?.id
        ?? getMetadataString((targetSession.metadata as Record<string, unknown> | null) ?? null, 'preferredWorkspaceId')
      const nextThinkingTier = hasOwn('thinkingTier')
        ? (profile.thinkingTier ?? state.thinkingTier)
        : (normalizeThinkingTier(targetSession.metadata?.preferredThinkingTier) ?? state.thinkingTier)
      const nextThinkingDisplayMode = hasOwn('thinkingDisplayMode')
        ? (profile.thinkingDisplayMode ?? state.thinkingDisplayMode)
        : (normalizeThinkingDisplayMode(targetSession.metadata?.preferredThinkingDisplayMode) ?? state.thinkingDisplayMode)
      const nextWorkspaceId = hasOwn('workspaceId')
        ? (profile.workspaceId ?? null)
        : currentWorkspaceId
      const nextWorkspaceCollectionId = hasOwn('workspaceCollectionId')
        ? profile.workspaceCollectionId ?? null
        : hasOwn('workspaceId') && nextWorkspaceId !== currentWorkspaceId
          ? null : getMetadataString((targetSession.metadata as Record<string, unknown> | null) ?? null, 'preferredWorkspaceCollectionId')
      const nextWorkspace = hasOwn('workspaceId')
        ? resolveWorkspaceById(state.workspaces, state.currentWorkspace, profile.workspaceId ?? null)
        : currentWorkspace
      const nextUseWorktree = hasOwn('useWorktree')
        ? (profile.useWorktree ?? state.useWorktree)
        : (typeof targetSession.metadata?.preferredUseWorktree === 'boolean' ? targetSession.metadata.preferredUseWorktree : state.useWorktree)
      const nextExecEnvironment = hasOwn('execEnvironment')
        ? (profile.execEnvironment ?? state.execEnvironment)
        : (normalizeExecEnvironment(targetSession.metadata?.preferredExecEnvironment) ?? state.execEnvironment)
      const nextWorkspacePreference = deriveWorkspacePreferenceMetadata(nextWorkspace, state.workspaces)

      const nextAgentConfig = targetSession.agentConfig
        ? (() => {
            const next = { ...targetSession.agentConfig } as Record<string, unknown>
            if (nextModelId) next.model = nextModelId
            else delete next.model
            if (nextBackendType) next.backendType = nextBackendType
            else delete next.backendType
            return next as SessionInfo['agentConfig']
          })()
        : undefined
      const nextMetadataAgentConfig = targetSession.metadata?.agentConfig && typeof targetSession.metadata.agentConfig === 'object'
        ? (() => {
            const next = { ...(targetSession.metadata.agentConfig as Record<string, unknown>) }
            if (nextModelId) next.model = nextModelId
            else delete next.model
            if (nextBackendType) next.backendType = nextBackendType
            else delete next.backendType
            return next
          })()
        : null
      const nextModelOption = nextModelId
        ? resolveSelectedModelOption(state.availableModels, nextModelId, nextBackendType ?? undefined)
        : undefined
      const nextApiProvider = nextBackendType === 'native_agent'
        ? nextModelOption?.providerId
        : undefined
      const nextMetadata = {
        ...(targetSession.metadata ?? {}),
        preferredModelId: nextModelOption?.id ?? nextModelId,
        preferredBackendType: nextBackendType,
        ...(nextApiProvider ? { preferredApiProvider: nextApiProvider } : {}),
        preferredThinkingTier: nextThinkingTier,
        preferredThinkingDisplayMode: nextThinkingDisplayMode,
        preferredWorkspaceId: nextWorkspaceId,
        preferredWorkspaceCollectionId: nextWorkspaceCollectionId,
        preferredWorkspacePath: nextWorkspacePreference.preferredWorkspacePath,
        preferredProjectPath: nextWorkspacePreference.preferredProjectPath,
        preferredUseWorktree: nextUseWorktree,
        preferredExecEnvironment: nextExecEnvironment,
        ...(nextMetadataAgentConfig ? { agentConfig: nextMetadataAgentConfig } : {}),
      }
      if (!nextApiProvider) {
        delete (nextMetadata as Record<string, unknown>).preferredApiProvider
      }

      set((current) => ({
        sessions: current.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                model: nextModelId ?? undefined,
                backendType: nextBackendType ?? null,
                ...(nextAgentConfig ? { agentConfig: nextAgentConfig } : {}),
                metadata: nextMetadata,
              }
            : session,
        ),
      }))

      void persistRendererSessionMetadataPatch({
        returnMetadata: false,
        sessionId,
        previous: targetSession.metadata,
        next: nextMetadata,
        touchUpdatedAt: true,
      }).catch((error) => console.warn('[Store] Failed to persist execution profile:', error))
    },

  }
}

// SPDX-License-Identifier: MPL-2.0
/** Session metadata projection and deferred synchronization runtime for store actions. */

import { create } from 'zustand';
import { createTranslator, detectAppLocale } from '@shared/i18n/core'
import {
  deriveWorkspacePreferenceMetadata,
  resolveBoundWorkspaceFromMetadata,
  resolveWorkspacePreferenceFromMetadata,
} from '@/features/workspace/workspaceDisplayNames'
import { deriveChatSessionTitle, isEmptyDraftSession } from '@/features/chat/history/chatSessionLifecycle'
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
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import {
  isChatModelSource,
  pickPreferredChatModel,
} from '@/features/chat/models/chatModelSourcePolicy'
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
import { createSessionMessagePageRequestEpochTracker } from '@/features/sessions/sessionMessagePageRequests'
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
import type { StoreApi } from 'zustand'
import { workbenchStorePersistence, type StoreWindowWithIdleCallback } from './workbenchStorePersistence'
import { persistRendererSessionMetadataPatch } from './sessionMetadataPatch'
import { createModelSelectionCoordinator } from './modelSelectionCoordinator'
import { pruneSessionMessageCache } from '@/features/sessions/sessionMessageCache'
import { forgetSessionViewMemory, resetSessionViewMemoryForTests } from '@/features/chat/history/sessionViewMemory'

export type WorkbenchStore = WorkbenchState & WorkbenchActions
export type WorkbenchStoreSet = StoreApi<WorkbenchStore>['setState']
export type WorkbenchStoreGet = StoreApi<WorkbenchStore>['getState']

export function createWorkbenchStoreRuntime(set: WorkbenchStoreSet, get: WorkbenchStoreGet) {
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

    let sessionSelectionRequestEpoch = 0
    const beginSessionSelectionRequest = () => {
      sessionSelectionRequestEpoch += 1
      return sessionSelectionRequestEpoch
    }
    const isSessionSelectionRequestCurrent = (selectionRequestEpoch: number) => (
      sessionSelectionRequestEpoch === selectionRequestEpoch
    )
    const getSessionSelectionRequestEpoch = () => sessionSelectionRequestEpoch
    const invalidateSessionSelectionRequests = () => {
      sessionSelectionRequestEpoch += 1
    }

    let sessionMessageCacheAccessSequence = 0
    const sessionMessageCacheAccessBySession = new Map<string, number>()
    const sessionMessagePageRequestEpochs = createSessionMessagePageRequestEpochTracker()
    const sessionMessageCacheUpdate = (state: WorkbenchState, options?: Readonly<{
      touchSessionId?: string | null
      touchSessionIds?: readonly string[]
      forgetSessionIds?: readonly string[]
      validSessionIds?: readonly string[]
    }>) => {
      for (const sessionId of options?.forgetSessionIds ?? []) {
        sessionMessageCacheAccessBySession.delete(sessionId)
      }
      const archivedSessionIds = new Set(
        state.sessions.filter(isSessionArchived).map((session) => session.id),
      )
      const validSessionIds = options?.validSessionIds ? new Set(options.validSessionIds) : undefined
      const hardForgottenIds = new Set<string>(options?.forgetSessionIds ?? [])
      for (const sessionId of archivedSessionIds) {
        if (sessionId !== state.currentSessionId) hardForgottenIds.add(sessionId)
      }
      if (validSessionIds) {
        for (const sessionId of sessionMessageCacheAccessBySession.keys()) {
          if (!validSessionIds.has(sessionId)) hardForgottenIds.add(sessionId)
        }
      }
      if (hardForgottenIds.size > 0) {
        forgetSessionViewMemory(hardForgottenIds)
      }
      for (const candidate of options?.touchSessionIds ?? [options?.touchSessionId]) {
        const touchedSessionId = candidate?.trim()
        if (!touchedSessionId) continue
        sessionMessageCacheAccessSequence += 1
        sessionMessageCacheAccessBySession.set(
          touchedSessionId,
          sessionMessageCacheAccessSequence,
        )
      }
      const cacheIds = [...new Set([
        ...Object.keys(state.messagesBySession),
        ...Object.keys(state.messageHistoryBySession),
      ])]
      for (const sessionId of cacheIds) {
        if (sessionMessageCacheAccessBySession.has(sessionId)) continue
        sessionMessageCacheAccessSequence += 1
        sessionMessageCacheAccessBySession.set(
          sessionId,
          sessionMessageCacheAccessSequence,
        )
      }
      const recentSessionIds = [...sessionMessageCacheAccessBySession.entries()]
        .sort((left, right) => left[1] - right[1])
        .map(([sessionId]) => sessionId)
      const result = pruneSessionMessageCache({
        currentSessionId: state.currentSessionId,
        viewedSessionIds: state.workbenchPanel.sessionId && state.workbenchPanel.tabs.includes('session') ? [state.workbenchPanel.sessionId] : [],
        messagesBySession: state.messagesBySession,
        messageHistoryBySession: state.messageHistoryBySession,
        recentSessionIds,
        ...(validSessionIds ? { validSessionIds } : {}),
        archivedSessionIds,
      })
      const retainedSessionIds = new Set(result.retainedSessionIds)
      for (const sessionId of sessionMessageCacheAccessBySession.keys()) {
        if (!retainedSessionIds.has(sessionId)) {
          sessionMessageCacheAccessBySession.delete(sessionId)
        }
      }
      sessionMessagePageRequestEpochs.retainOnly(retainedSessionIds)
      return result.changed ? {
        messagesBySession: result.messagesBySession,
        messageHistoryBySession: result.messageHistoryBySession,
      } : undefined
    }
    const maintainSessionMessageCache = (options?: Parameters<typeof sessionMessageCacheUpdate>[1]) => {
      const patch = sessionMessageCacheUpdate(get(), options)
      if (patch) set(patch)
    }
    const resetSessionMessageCacheTracking = () => {
      sessionMessageCacheAccessBySession.clear()
      sessionMessageCacheAccessSequence = 0
      sessionMessagePageRequestEpochs.reset()
      resetSessionViewMemoryForTests()
    }

    const persistSessionMetadataChange = (input: Readonly<{
      sessionId: string
      previous: Record<string, unknown> | null | undefined
      next: Record<string, unknown> | null | undefined
      touchUpdatedAt?: boolean
    }>) => {
      void persistRendererSessionMetadataPatch({ ...input, returnMetadata: false }).catch((error) => {
        console.warn('[Store] Failed to persist session state intent:', error)
      })
    }

    const modelSelectionCoordinator = createModelSelectionCoordinator({
      get,
      set,
      resolveModelOption: (models, modelId, backendType) => resolveSelectedModelOption(
        [...models],
        modelId,
        backendType,
      ),
      persist: persistRendererSessionMetadataPatch,
      sessionEpoch: getSessionSelectionRequestEpoch,
    })
    const selectModelWithPersistence = (modelId: string) => (
      modelSelectionCoordinator.select({ modelId })
    )
    const selectModelAfterPersistence = (modelId: string) => (
      modelSelectionCoordinator.selectConfirmed({ modelId })
    )
    const selectModelPairWithPersistence = (
      modelId: string,
      backendType: BackendType,
    ) => modelSelectionCoordinator.selectPair({ modelId, backendType })

    const persistCurrentSessionInteractionPreferences = (input: {
      thinkingTier?: ThinkingTier
      thinkingDisplayMode?: ThinkingDisplayMode
    }) => {
      const currentSessionId = get().currentSessionId
      if (!currentSessionId) return

      const currentSession = get().sessions.find((session) => session.id === currentSessionId)
      const nextMetadata = {
        ...(currentSession?.metadata ?? {}),
        preferredThinkingTier: input.thinkingTier ?? get().thinkingTier,
        preferredThinkingDisplayMode: input.thinkingDisplayMode ?? get().thinkingDisplayMode,
      }

      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === currentSessionId
            ? {
                ...session,
                metadata: nextMetadata,
              }
            : session
        ),
      }))

      persistSessionMetadataChange({
        sessionId: currentSessionId,
        previous: currentSession?.metadata,
        next: nextMetadata,
        touchUpdatedAt: true,
      })
    }

    const persistSessionWorkContext = (sessionId: string, workspace: Workspace | null | undefined) => {
      const wb = getWb()
      if (!sessionId || !workspace?.path || !wb?.resolveWorkspaceWorkContext) {
        return
      }

      void wb.resolveWorkspaceWorkContext(workspace)
        .then((workContext: SessionWorkContext) => {
          const currentSession = get().sessions.find((session) => session.id === sessionId)
          if (!currentSession) return
          const nextMetadata = {
            ...(currentSession.metadata ?? {}),
            workContext,
          }

          set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? {
                    ...session,
                    workContext,
                    metadata: nextMetadata,
                  }
                : session
            ),
          }))

          persistSessionMetadataChange({
            sessionId,
            previous: currentSession.metadata,
            next: nextMetadata,
            touchUpdatedAt: true,
          })
        })
        .catch(() => {
          // Work context is advisory metadata; workspace switching should not fail on it.
        })
    }

    const persistCurrentSessionWorkspacePreferences = (input?: {
      workspaceId?: string | null
      workspaceCollectionId?: string | null
      useWorktree?: boolean
      execEnvironment?: ExecEnvironment
    }) => {
      const state = get()
      const currentSessionId = state.currentSessionId
      if (!currentSessionId) return

      const currentSession = state.sessions.find((session) => session.id === currentSessionId)
      const explicitWorkspaceId = input && Object.prototype.hasOwnProperty.call(input, 'workspaceId')
      const preferredWorkspace = explicitWorkspaceId
        ? resolveWorkspaceById(
            state.workspaces,
            state.currentWorkspace,
            input?.workspaceId ?? null,
          )
        : resolveWorkspaceFromMetadataRecord(
            (currentSession?.metadata as Record<string, unknown> | null) ?? null,
            state.workspaces,
            state.currentWorkspace,
          )
      const workspacePreference = deriveWorkspacePreferenceMetadata(preferredWorkspace, state.workspaces)
      const nextMetadata = {
        ...(currentSession?.metadata ?? {}),
        preferredWorkspaceId: explicitWorkspaceId
          ? (input?.workspaceId ?? null)
          : workspacePreference.preferredWorkspaceId,
        preferredWorkspaceCollectionId: input && Object.prototype.hasOwnProperty.call(input, 'workspaceCollectionId')
          ? input.workspaceCollectionId ?? null : state.preferredWorkspaceCollectionId,
        preferredWorkspacePath: workspacePreference.preferredWorkspacePath,
        preferredProjectPath: workspacePreference.preferredProjectPath,
        preferredUseWorktree: input?.useWorktree ?? state.useWorktree,
        preferredExecEnvironment: input?.execEnvironment ?? state.execEnvironment,
      }

      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === currentSessionId
            ? {
                ...session,
                metadata: nextMetadata,
              }
            : session
        ),
      }))

      persistSessionMetadataChange({
        sessionId: currentSessionId,
        previous: currentSession?.metadata,
        next: nextMetadata,
        touchUpdatedAt: true,
      })
      persistSessionWorkContext(currentSessionId, preferredWorkspace)
    }

    const persistCurrentSessionWorkbenchState = (input: {
      activeView?: ActiveView
      sessionFocus?: Omit<SessionFocusState, 'updatedAt'> | null
      chatMessageFocus?: Omit<ChatMessageFocusState, 'updatedAt'> | null
    }) => {
      const currentSessionId = get().currentSessionId
      if (!currentSessionId) return

      const currentSession = get().sessions.find((session) => session.id === currentSessionId)
      const nextMetadata = {
        ...(currentSession?.metadata ?? {}),
      } as Record<string, unknown>

      if (input.activeView) {
        nextMetadata.preferredActiveView = input.activeView
      }
      if ('sessionFocus' in input) {
        nextMetadata[PREFERRED_SESSION_FOCUS_KEY] = input.sessionFocus ?? null
      }
      if ('chatMessageFocus' in input) {
        nextMetadata[PREFERRED_CHAT_MESSAGE_FOCUS_KEY] = input.chatMessageFocus ?? null
      }

      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === currentSessionId
            ? {
                ...session,
                metadata: nextMetadata,
              }
            : session
        ),
      }))

      persistSessionMetadataChange({
        sessionId: currentSessionId,
        previous: currentSession?.metadata,
        next: nextMetadata,
        touchUpdatedAt: true,
      })
    }

    const persistSessionMountedPlan = (sessionId: string, plan: Plan | null) => {
      const targetSession = get().sessions.find((session) => session.id === sessionId)
      if (!targetSession) return

      const nextMetadata = {
        ...(targetSession.metadata ?? {}),
      } as Record<string, unknown>

      if (plan) {
        nextMetadata[SESSION_CURRENT_PLAN_MOUNT_KEY] = toSessionMountedPlanSnapshot(plan)
      } else {
        delete nextMetadata[SESSION_CURRENT_PLAN_MOUNT_KEY]
      }

      const normalizedMetadata = Object.keys(nextMetadata).length > 0 ? nextMetadata : null
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                metadata: normalizedMetadata,
              }
            : session,
        ),
      }))

      persistSessionMetadataChange({
        sessionId,
        previous: targetSession.metadata,
        next: normalizedMetadata,
        touchUpdatedAt: true,
      })
    }

    const persistCurrentSessionMountedPlan = (plan: Plan | null) => {
      const currentSessionId = get().currentSessionId
      if (!currentSessionId) return
      persistSessionMountedPlan(currentSessionId, plan)
    }

    const stripRecordedAt = (value: unknown): unknown => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return value ?? null
      }
      const { recordedAt: _recordedAt, ...rest } = value as Record<string, unknown>
      return rest
    }

    const syncCurrentSessionObjectState = () => {
      const state = get()
      const sessionId = state.currentSessionId
      if (!sessionId) return

      const currentSession = state.sessions.find((session) => session.id === sessionId)
      if (!currentSession) return

      const metadataPatch = buildSessionObjectStateMetadata(state)
      const nextMetadata = { ...(currentSession.metadata ?? {}) }

      if (metadataPatch) {
        Object.assign(nextMetadata, metadataPatch)
      } else {
        delete nextMetadata[SESSION_OBJECT_STATE_KEY]
        delete nextMetadata[SESSION_DOMAIN_OBJECT_GRAPH_KEY]
      }

      const previousSerialized = JSON.stringify({
        objectState: stripRecordedAt(currentSession.metadata?.[SESSION_OBJECT_STATE_KEY]),
        objectGraph: stripRecordedAt(currentSession.metadata?.[SESSION_DOMAIN_OBJECT_GRAPH_KEY]),
      })
      const nextSerialized = JSON.stringify({
        objectState: stripRecordedAt(nextMetadata[SESSION_OBJECT_STATE_KEY]),
        objectGraph: stripRecordedAt(nextMetadata[SESSION_DOMAIN_OBJECT_GRAPH_KEY]),
      })
      if (previousSerialized === nextSerialized) {
        return
      }

      const normalizedMetadata = Object.keys(nextMetadata).length > 0 ? nextMetadata : null
      set({
        sessions: updateSessionById(state.sessions, sessionId, (session) => ({
          ...session,
          metadata: normalizedMetadata,
        })),
      })
      persistSessionMetadataChange({
        sessionId,
        previous: currentSession.metadata,
        next: normalizedMetadata,
      })
    }

    let currentSessionProjectionSyncTimer: ReturnType<typeof setTimeout> | null = null
    let currentSessionProjectionIdleHandle: number | null = null
    let scheduledProjectionSessionId: string | null = null

    const cancelScheduledCurrentSessionProjectionSync = () => {
      if (currentSessionProjectionSyncTimer) {
        clearTimeout(currentSessionProjectionSyncTimer)
        currentSessionProjectionSyncTimer = null
      }
      if (
        currentSessionProjectionIdleHandle !== null
        && typeof window !== 'undefined'
        && typeof (window as StoreWindowWithIdleCallback).cancelIdleCallback === 'function'
      ) {
        ;(window as StoreWindowWithIdleCallback).cancelIdleCallback!(currentSessionProjectionIdleHandle)
        currentSessionProjectionIdleHandle = null
      }
      scheduledProjectionSessionId = null
    }

    const syncCurrentSessionProjectionsNow = () => {
      cancelScheduledCurrentSessionProjectionSync()
      syncCurrentSessionObjectState()
    }

    const scheduleCurrentSessionProjectionSync = (sessionId: string) => {
      scheduledProjectionSessionId = sessionId
      if (currentSessionProjectionSyncTimer) {
        return
      }
      currentSessionProjectionSyncTimer = setTimeout(() => {
        currentSessionProjectionSyncTimer = null
        const runProjectionSync = () => {
          currentSessionProjectionIdleHandle = null
          const targetSessionId = scheduledProjectionSessionId
          scheduledProjectionSessionId = null
          if (!targetSessionId || get().currentSessionId !== targetSessionId) {
            return
          }
          syncCurrentSessionObjectState()
        }

        if (
          typeof window !== 'undefined'
          && typeof (window as StoreWindowWithIdleCallback).requestIdleCallback === 'function'
        ) {
          currentSessionProjectionIdleHandle = (window as StoreWindowWithIdleCallback).requestIdleCallback!(
            runProjectionSync,
            { timeout: MESSAGE_PROJECTION_IDLE_TIMEOUT_MS },
          )
          return
        }
        setTimeout(runProjectionSync, 0)
      }, MESSAGE_PROJECTION_SYNC_DELAY_MS)
    }

    const syncCurrentSessionProjectionsForMessageUpdate = (
      sessionId: string,
      options?: MessageProjectionUpdateOptions,
    ) => {
      if (options?.ephemeral || options?.deferProjection) {
        return
      }
      if (options?.scheduleProjection) {
        scheduleCurrentSessionProjectionSync(sessionId)
        return
      }
      syncCurrentSessionProjectionsNow()
    }

    const buildActiveViewSessionMetadataUpdate = (
      session: SessionInfo | null | undefined,
      view: ActiveView,
    ): { shouldPersist: boolean; metadata: Record<string, unknown> } => {
      const hasChatMessageFocusMetadata = session?.metadata
        ? Object.prototype.hasOwnProperty.call(session.metadata, PREFERRED_CHAT_MESSAGE_FOCUS_KEY)
        : false
      const shouldPersist = Boolean(
        session
        && (
          session.metadata?.preferredActiveView !== view
          || (view !== 'chat' && hasChatMessageFocusMetadata)
        ),
      )
      const metadata: Record<string, unknown> = shouldPersist
        ? {
            ...(session?.metadata ?? {}),
            preferredActiveView: view,
          }
        : session?.metadata ?? { preferredActiveView: view }
      if (view !== 'chat') {
        delete metadata[PREFERRED_CHAT_MESSAGE_FOCUS_KEY]
      }
      return { shouldPersist, metadata }
    }

    let activeViewMetadataIdleHandle: number | null = null
    let activeViewMetadataTimer: ReturnType<typeof setTimeout> | null = null
    const pendingActiveViewMetadataBySession = new Map<string, ActiveView>()

    const flushDeferredActiveViewMetadata = () => {
      activeViewMetadataIdleHandle = null
      if (activeViewMetadataTimer) {
        clearTimeout(activeViewMetadataTimer)
        activeViewMetadataTimer = null
      }
      const pending = [...pendingActiveViewMetadataBySession.entries()]
      pendingActiveViewMetadataBySession.clear()
      for (const [sessionId, view] of pending) {
        const session = get().sessions.find((candidate) => candidate.id === sessionId)
        const update = buildActiveViewSessionMetadataUpdate(session, view)
        if (!session || !update.shouldPersist) {
          continue
        }
        set((s) => ({
          sessions: updateSessionById(s.sessions, sessionId, (item) => ({
            ...item,
            metadata: update.metadata,
          })),
        }))
        persistSessionMetadataChange({
          sessionId,
          previous: session.metadata,
          next: update.metadata,
          touchUpdatedAt: true,
        })
      }
    }

    const scheduleDeferredActiveViewMetadata = (sessionId: string, view: ActiveView) => {
      pendingActiveViewMetadataBySession.set(sessionId, view)
      if (activeViewMetadataIdleHandle !== null || activeViewMetadataTimer) {
        return
      }
      if (
        typeof window !== 'undefined'
        && typeof (window as StoreWindowWithIdleCallback).requestIdleCallback === 'function'
      ) {
        activeViewMetadataIdleHandle = (window as StoreWindowWithIdleCallback).requestIdleCallback!(
          flushDeferredActiveViewMetadata,
          { timeout: ACTIVE_VIEW_METADATA_IDLE_TIMEOUT_MS },
        )
        return
      }
      activeViewMetadataTimer = setTimeout(flushDeferredActiveViewMetadata, 250)
    }

  return {
    beginSessionSelectionRequest,
    isSessionSelectionRequestCurrent,
    getSessionSelectionRequestEpoch,
    invalidateSessionSelectionRequests,
    maintainSessionMessageCache,
    sessionMessageCacheUpdate,
    resetSessionMessageCacheTracking,
    beginSessionMessagePageRequest: sessionMessagePageRequestEpochs.begin,
    invalidateSessionMessagePageRequests: sessionMessagePageRequestEpochs.invalidate,
    isSessionMessagePageRequestCurrent: sessionMessagePageRequestEpochs.isCurrent,
    acceptHostModelSelection: modelSelectionCoordinator.acceptHostSelection,
    selectModelWithPersistence,
    selectModelAfterPersistence,
    selectModelPairWithPersistence,
    persistCurrentSessionInteractionPreferences,
    persistSessionWorkContext,
    persistCurrentSessionWorkspacePreferences,
    persistCurrentSessionWorkbenchState,
    persistSessionMountedPlan,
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
  }
}

export type WorkbenchStoreRuntime = ReturnType<typeof createWorkbenchStoreRuntime>

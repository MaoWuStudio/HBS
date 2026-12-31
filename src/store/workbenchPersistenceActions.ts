// SPDX-License-Identifier: MPL-2.0
/** SQLite hydration, session switching, and global reset actions. */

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
  readSessionExecutionRoute,
  resolveSessionExecutionRoute,
  writeSessionExecutionRouteMetadata,
} from '@shared/runtime/sessionExecutionRoute'
import {
  isChatModelSource,
  pickPreferredChatModel,
} from '@/features/chat/models/chatModelSourcePolicy'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
import { mergeAuthoritativeReloadedMessages } from '@/features/chat/history/messageReloadMerge'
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
import type { StartupSessionBehavior } from '@shared/app/productBootstrap'
import { BUILTIN_SETTINGS } from '@shared/settings/settingsRegistry'
import type { SessionIndexCursor } from '@shared/chat/sessionDiscovery'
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
import {
  hydrateSessionIndexEntryMetadata,
  retainOnlyActiveSessionMetadata,
} from './sessionIndexMetadataHydration'
import { runSerializedMainWorkspaceMutation } from '@/features/workspace/workspaceMainActivation'

function embeddedOrLegacySessionMetadata(
  session: SessionInfo,
): Promise<Record<string, unknown> | null> {
  if (
    Object.prototype.hasOwnProperty.call(session, 'metadata')
    || session.sessionKind === undefined
  ) {
    return Promise.resolve(session.metadata ?? null)
  }
  return Promise.reject(new Error('Selected session metadata bridge is unavailable.'))
}

export function createWorkbenchPersistenceActions(
  set: WorkbenchStoreSet,
  get: WorkbenchStoreGet,
  runtime: WorkbenchStoreRuntime,
): Partial<WorkbenchActions> {
  let indexGeneration = 0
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
  const {
    beginSessionSelectionRequest,
    isSessionSelectionRequestCurrent,
    invalidateSessionSelectionRequests,
    maintainSessionMessageCache,
    resetSessionMessageCacheTracking,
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

  const syncMainWorkspaceSelectionForSession = async (
    sessionId: string,
    workspace: Workspace | null,
  ) => {
    if (!workspace?.id) {
      return
    }

    try {
      await runSerializedMainWorkspaceMutation(async () => {
        if (get().currentSessionId !== sessionId) {
          return
        }

        const registeredWorkspace = get().workspaces.find((candidate) => candidate.id === workspace.id)
        const activateWorkspace = getWb()?.activateWorkspace
        if (!registeredWorkspace || !activateWorkspace) {
          return
        }

        const activated = await activateWorkspace(registeredWorkspace.id)
        if (!activated || activated.id !== registeredWorkspace.id) {
          throw new Error('workspace_registry_activation_mismatch')
        }
      })
    } catch (error) {
      // Session metadata remains the runtime authority. A missing/offline workspace
      // must not prevent opening the conversation, but the Main plan pointer should
      // never fail silently when a registered workspace was expected to follow it.
      console.warn('[Store] 同步会话工作区到 Main 失败:', error)
    }
  }

  return {
    // -- SQLite 持久化 --
    hydrateSessionIndex: async (options) => {
      const selectionRequestEpoch = beginSessionSelectionRequest()
      const wb = getWb()
      if (!wb?.listSessions) {
        console.warn('[Store] session index bridge 不可用，跳过')
        return
      }
      const generation = ++indexGeneration
      let completion: Promise<boolean> | undefined
      try {
        const initial = get()
        const paged = typeof wb.listSessionPage === 'function'
        const sessionIndexPromise = paged ? undefined : wb.listSessions()
        const defaultStartupSessionBehavior = BUILTIN_SETTINGS['windowBehavior.startupSessionBehavior'].default
        const startupSessionBehaviorPromise = wb.getProductBootstrap
          ? Promise.resolve()
              .then(() => wb.getProductBootstrap())
              .then((bootstrap): StartupSessionBehavior => (
                bootstrap?.windowBehavior?.startupSessionBehavior === 'restore_last'
                  ? 'restore_last'
                  : bootstrap?.windowBehavior?.startupSessionBehavior === 'new_session'
                    ? 'new_session'
                    : defaultStartupSessionBehavior
              ))
              .catch((err) => {
                console.warn('[Store] 读取启动会话设置失败，使用默认值:', err)
                return defaultStartupSessionBehavior
              })
          : Promise.resolve<StartupSessionBehavior>(defaultStartupSessionBehavior)
        const lastSessionPromise = wb.getLastSessionId
          ? Promise.resolve().then(() => wb.getLastSessionId()).catch((err) => {
              console.warn('[Store] 读取最后会话配置失败，回退到最近会话:', err)
              return undefined
            })
          : Promise.resolve<string | null>(null)
        const archiveSettingsPromise = wb.getArchiveSettings
          ? Promise.resolve().then(() => wb.getArchiveSettings()).catch((err) => {
              console.warn('[Store] 读取归档设置失败，跳过自动归档:', err)
              return null
            })
          : Promise.resolve<{ autoArchiveDays?: number | null } | null>(null)

        let index: SessionInfo[]
        let remaining: SessionIndexCursor | null = null
        if (sessionIndexPromise) {
          index = await sessionIndexPromise
        } else {
          const startupSessionBehavior = await startupSessionBehaviorPromise
          const includeSessionIds = [
            startupSessionBehavior === 'restore_last' ? await lastSessionPromise : null,
            initial.currentSessionId,
          ].filter((id): id is string => Boolean(id))
          const first = await wb.listSessionPage({ includeSessionIds })
          const items = new Map(first.sessions.map(item => [item.id, item]))
          remaining = first.nextCursor
          // Only publish a partial list on cold start, and only once we know
          // that an archived fallback cannot displace an active conversation.
          const preview = [...first.sessions, ...first.included]
          const canPreview = !initial.sessions.length && !get().sessions.length
            && getDefaultSelectableSessions(preview).some(item => !isSessionArchived(item))
          if (canPreview) {
            for (const item of first.included) items.set(item.id, item)
          } else {
            while (remaining && generation === indexGeneration) {
              const page = await wb.listSessionPage({ cursor: remaining })
              for (const item of page.sessions) items.set(item.id, item)
              remaining = page.nextCursor
            }
          }
          index = [...items.values()]
        }
        if (!isSessionSelectionRequestCurrent(selectionRequestEpoch)) {
          return
        }
        set((latest) => {
          const active = latest.sessions.find((session) => session.id === latest.currentSessionId)
          const entries = index.map((session) => (
            session.id === active?.id && active.metadata != null && !Object.hasOwn(session, 'metadata')
              ? { ...session, metadata: active.metadata, agentConfig: active.agentConfig }
              : session
          ))
          return { sessions: retainOnlyActiveSessionMetadata(entries, latest.currentSessionId) }
        })
        if (remaining) {
          const start = remaining
          completion = (async () => {
            const tail = new Map<string, SessionInfo>()
            const seen = new Set(index.map(item => item.id))
            let cursor: SessionIndexCursor | null = start
            while (cursor && generation === indexGeneration) {
              const page = await wb.listSessionPage({ cursor })
              for (const item of page.sessions) if (!seen.has(item.id)) tail.set(item.id, item)
              cursor = page.nextCursor
            }
            if (generation !== indexGeneration) return false
            // A live delta or an explicit switch may have landed during paging.
            // Keep those newer entries and never restore a removed preview row.
            const current = get().sessions
            for (const item of current) tail.delete(item.id)
            const sessions = [...current, ...tail.values()].sort((a, b) =>
              getSessionListSortTimestamp(b) - getSessionListSortTimestamp(a)
              || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
            set({ sessions })
            maintainSessionMessageCache({ validSessionIds: sessions.map(item => item.id) })
            return true
          })().catch(error => {
            console.warn('[Store] 读取后续会话列表失败:', error)
            if (generation === indexGeneration) get().addToast({
              type: 'error',
              message: storeT()('prototype.ui.incompleteSessionIndex', { message: error instanceof Error ? error.message : String(error) }),
            })
            return false
          })
        } else {
          maintainSessionMessageCache({ validSessionIds: index.map((session) => session.id) })
        }

        const [startupSessionBehavior, persistedLastSessionId] = await Promise.all([
          startupSessionBehaviorPromise,
          lastSessionPromise,
        ])
        if (!isSessionSelectionRequestCurrent(selectionRequestEpoch)) {
          return
        }
        const { currentSessionId: currentSid, sessions } = get()
        const selectableSessions = getDefaultSelectableSessions(sessions)
        const sessionById = new Map(sessions.map((session) => [session.id, session]))
        const selectableSessionIds = new Set(selectableSessions.map((session) => session.id))
        const persistedPreferredSessionId = resolveUserFacingSessionId(
          persistedLastSessionId,
          sessionById,
          selectableSessionIds,
        )
        const currentPreferredSessionId = resolveUserFacingSessionId(
          currentSid,
          sessionById,
          selectableSessionIds,
        )
        const preferredSessionId = startupSessionBehavior === 'restore_last'
          ? persistedPreferredSessionId
            ?? currentPreferredSessionId
            ?? (selectableSessions[0]?.id ?? null)
          : currentPreferredSessionId

        void archiveSettingsPromise.then(async (settings) => {
          if (completion && !await completion) return
          if (!settings || persistedLastSessionId === undefined || !isSessionSelectionRequestCurrent(selectionRequestEpoch)) return
          const latest = get()
          const excludedSessionIds = new Set(
            [latest.currentSessionId, currentSid, currentPreferredSessionId, persistedLastSessionId, preferredSessionId]
              .filter((id): id is string => Boolean(id)),
          )
          const entries = applyAutoArchivePolicy(latest.sessions, settings.autoArchiveDays, excludedSessionIds)
          if (!entries.length) return
          const { failures } = await get().changeSessionArchives({ operation: 'auto', entries })
          for (const failure of failures) console.warn('[Store] 保存自动归档失败:', failure.sessionId, failure.message)
        }).catch((error) => console.warn('[Store] 应用自动归档失败:', error))

        if (!preferredSessionId) return

        const preferredIndexSession = sessions.find((session) => session.id === preferredSessionId)
        if (!preferredIndexSession) return
        const metadataPromise = wb.getSessionMetadata
          ? wb.getSessionMetadata(preferredSessionId)
          : embeddedOrLegacySessionMetadata(preferredIndexSession)
        const messagePagePromise = loadPersistedMessagePage(wb, preferredSessionId, {
          limit: INITIAL_MESSAGE_PAGE_SIZE,
        })
        const [metadataResult, messagePageResult] = await Promise.allSettled([
          metadataPromise,
          messagePagePromise,
        ])
        if (metadataResult.status === 'rejected') {
          console.warn('[Store] 恢复默认会话元数据失败:', metadataResult.reason)
        }
        if (messagePageResult.status === 'rejected') {
          console.warn('[Store] 恢复默认会话消息失败:', messagePageResult.reason)
        }
        if (
          !isSessionSelectionRequestCurrent(selectionRequestEpoch)
          || messagePageResult.status === 'rejected'
        ) {
          return
        }
        const messages: ChatMessage[] = messagePageResult.value.messages
        const messageHistory = messagePageResult.value.history
        const latestSessions = get().sessions
        const latestIndexSession = latestSessions.find((session) => session.id === preferredSessionId)
        if (!latestIndexSession) return
        const preferredSession = metadataResult.status === 'fulfilled'
          ? hydrateSessionIndexEntryMetadata(latestIndexSession, metadataResult.value)
          : latestIndexSession
        const hydratedSessions = retainOnlyActiveSessionMetadata(
          latestSessions.map((session) => session.id === preferredSessionId ? preferredSession : session),
          preferredSessionId,
        )
        const recoveryDiagnostics = deriveSessionRecoveryDiagnostics(preferredSession.metadata)
        const recovered = deriveRecoveredWorksurfaceState(preferredSession.metadata)
        const recoveredExecution = deriveRecoveredExecutionSelection(
          preferredSession.metadata,
          preferredSession.backendType,
          get().availableModels,
          get().selectedModel,
          get().selectedBackendType,
        )
        const recoveredInteraction = deriveRecoveredInteractionPreferences(preferredSession.metadata, {
          thinkingTier: get().thinkingTier,
          thinkingDisplayMode: get().thinkingDisplayMode,
        })
        const recoveredWorkspace = deriveRecoveredWorkspacePreferences(preferredSession.metadata, get().workspaces, {
          currentWorkspace: get().currentWorkspace,
          useWorktree: get().useWorktree,
          execEnvironment: get().execEnvironment,
        })
        const recoveredMountedPlan = deriveSessionMountedPlanFromMetadata(preferredSession.metadata)
        const preservedPlanState = options?.preservePlanState
          ? {
              currentPlan: get().currentPlan,
              pendingPlanApproval: get().pendingPlanApproval,
            }
          : {}

        set((latest) => {
          const preserveExternalFilesSurface = Boolean(
            latest.filesWorksurface.independentWorkspace && latest.filesWorksurface.selectedPath,
          )
          return {
          sessions: hydratedSessions,
          currentSessionId: preferredSessionId,
          messages,
          ...createSessionScopedResetState(),
          currentPlan: recoveredMountedPlan,
          ...preservedPlanState,
          activeView: options?.preserveActiveView
            ? latest.activeView
            : preserveExternalFilesSurface
              ? 'chat'
              : recovered.activeView,
          selectedModel: recoveredExecution.selectedModel,
          selectedBackendType: recoveredExecution.selectedBackendType,
            thinkingTier: recoveredInteraction.thinkingTier,
            thinkingDisplayMode: recoveredInteraction.thinkingDisplayMode,
            currentWorkspace: recoveredWorkspace.currentWorkspace,
            preferredWorkspaceCollectionId: recoveredWorkspace.preferredWorkspaceCollectionId,
            useWorktree: recoveredWorkspace.useWorktree,
            execEnvironment: recoveredWorkspace.execEnvironment,
            messagesBySession: {
              ...latest.messagesBySession,
              [preferredSessionId]: messages,
            },
            messageHistoryBySession: {
              ...latest.messageHistoryBySession,
              [preferredSessionId]: messageHistory,
            },
            sessionFocus: recovered.sessionFocus,
            chatMessageFocus: recovered.chatMessageFocus,
            filesWorksurface: preserveExternalFilesSurface ? latest.filesWorksurface : recovered.filesWorksurface,
            diffWorksurface: recovered.diffWorksurface,
          }
        })
        maintainSessionMessageCache({
          touchSessionId: preferredSessionId,
          ...(!completion ? { validSessionIds: hydratedSessions.map((session) => session.id) } : {}),
        })
        // Background hydration also runs in standalone plugin/help pages that
        // retain the previous activeView. A fallback is not a navigation intent.
        if (!options?.preserveActiveView && persistedLastSessionId !== undefined && persistedLastSessionId !== preferredSessionId) {
          persistLastSessionId(preferredSessionId)
        }
        void syncMainWorkspaceSelectionForSession(
          preferredSessionId,
          recoveredWorkspace.currentWorkspace,
        )
        console.info('[Store] 从 DB 加载会话:', hydratedSessions.length, '个')
        console.info('[Store] 恢复会话消息:', messages.length, '条')
        console.info('[Store] 默认会话恢复诊断:', preferredSessionId, formatSessionRecoveryDiagnostics(recoveryDiagnostics))
      } catch (err) {
        console.warn('[Store] 加载会话失败（DB 可能未就绪）:', err)
      } finally {
        await completion
      }
    },

    switchSession: async (sessionId: string, options) => {
      const selectionRequestEpoch = beginSessionSelectionRequest()
      const wb = getWb()
      const initialState = get()
      const initialTargetSession = initialState.sessions.find((session) => session.id === sessionId)
      if (!initialTargetSession) return 'unavailable'
      // Even selecting the current session claims the latest selection intent.
      // This prevents an older in-flight switch from overwriting a deliberate
      // re-selection without paying the cost of reloading the active history.
      if (initialState.currentSessionId === sessionId) return 'activated'
      const targetMetadataResultPromise = (
        wb?.getSessionMetadata
          ? wb.getSessionMetadata(sessionId)
          : embeddedOrLegacySessionMetadata(initialTargetSession)
      ).then(
        (metadata) => ({ ok: true as const, metadata }),
        (error) => ({ ok: false as const, error }),
      )

      // 从 DB 加载目标会话消息
      let restoredMessages: ChatMessage[] = []
      let restoredMessageHistory = initialState.messageHistoryBySession[sessionId] ?? createMessageHistoryPageState([], false)
      let targetMessageLoadSucceeded = false
      let targetMessageLoadFailed = false
      // A durable page is the authority whenever the bridge is available.
      // Cache is only an offline fallback; otherwise a background update to a
      // non-current session could leave a deleted suffix alive indefinitely.
      if (wb?.loadMessagePage) {
        try {
          const page = await loadPersistedMessagePage(wb, sessionId, {
            limit: INITIAL_MESSAGE_PAGE_SIZE,
          })
          restoredMessages = page.messages
          restoredMessageHistory = page.history
          targetMessageLoadSucceeded = true
        } catch (err) {
          console.warn('[Store] 加载消息失败:', err)
          targetMessageLoadFailed = true
        }
      } else if (initialState.messagesBySession[sessionId]) {
        restoredMessages = initialState.messagesBySession[sessionId]
        targetMessageLoadSucceeded = true
      }
      const targetMetadataResult = await targetMetadataResultPromise
      if (!targetMetadataResult.ok) {
        console.warn('[Store] 加载会话元数据失败:', targetMetadataResult.error)
      }

      if (!isSessionSelectionRequestCurrent(selectionRequestEpoch)) return 'superseded'
      if (targetMessageLoadFailed) return 'unavailable'

      const currentState = get()
      const nextIndexSession = currentState.sessions.find((session) => session.id === sessionId)
      if (
        !nextIndexSession
        || (!targetMessageLoadSucceeded && nextIndexSession.messageCount > 0)
      ) {
        return 'unavailable'
      }
      const nextSession = targetMetadataResult.ok
        ? hydrateSessionIndexEntryMetadata(nextIndexSession, targetMetadataResult.metadata)
        : nextIndexSession
      const recoveryDiagnostics = deriveSessionRecoveryDiagnostics(nextSession.metadata)
      const recovered = deriveRecoveredWorksurfaceState(nextSession.metadata)
      const recoveredExecution = deriveRecoveredExecutionSelection(
        nextSession.metadata,
        nextSession.backendType,
        currentState.availableModels,
        currentState.selectedModel,
        currentState.selectedBackendType,
      )
      const recoveredInteraction = deriveRecoveredInteractionPreferences(nextSession.metadata, {
        thinkingTier: currentState.thinkingTier,
        thinkingDisplayMode: currentState.thinkingDisplayMode,
      })
      const recoveredWorkspace = deriveRecoveredWorkspacePreferences(nextSession.metadata, currentState.workspaces, {
        currentWorkspace: currentState.currentWorkspace,
        useWorktree: currentState.useWorktree,
        execEnvironment: currentState.execEnvironment,
      })
      const recoveredMountedPlan = deriveSessionMountedPlanFromMetadata(nextSession.metadata)

      set((latest) => {
        const cachedTargetMessages = latest.currentSessionId === sessionId
          ? latest.messages
          : latest.messagesBySession[sessionId] ?? []
        const nextMessages = targetMessageLoadSucceeded
          ? mergeAuthoritativeReloadedMessages(cachedTargetMessages, restoredMessages)
          : restoredMessages
        return {
          sessions: retainOnlyActiveSessionMetadata(
            latest.sessions.map((session) => session.id === sessionId ? nextSession : session),
            sessionId,
          ),
          currentSessionId: sessionId,
          messages: nextMessages,
          messagesBySession: targetMessageLoadSucceeded
            ? {
                ...latest.messagesBySession,
                [sessionId]: nextMessages,
              }
            : latest.messagesBySession,
          messageHistoryBySession: targetMessageLoadSucceeded
            ? {
                ...latest.messageHistoryBySession,
                [sessionId]: restoredMessageHistory,
              }
            : latest.messageHistoryBySession,
          ...createSessionScopedResetState(),
          currentPlan: recoveredMountedPlan,
          activeView: options?.preserveActiveView ? latest.activeView : recovered.activeView,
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
      if (isUserFacingSession(nextSession)) persistLastSessionId(sessionId)
      void syncMainWorkspaceSelectionForSession(
        sessionId,
        recoveredWorkspace.currentWorkspace,
      )
      console.info('[Store] 切换会话恢复诊断:', sessionId, formatSessionRecoveryDiagnostics(recoveryDiagnostics))
      if (get().currentSessionId === sessionId) return 'activated'
      return isSessionSelectionRequestCurrent(selectionRequestEpoch)
        ? 'unavailable'
        : 'superseded'
    },

    // -- 全局 --
    reset: () => {
      invalidateSessionSelectionRequests()
      indexGeneration++
      resetSessionMessageCacheTracking()
      set(initialState)
    },
  }
}

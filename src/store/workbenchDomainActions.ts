// SPDX-License-Identifier: MPL-2.0
/** Plan, model, UI, workspace, and backend actions. */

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
import {
  doesPlanOwnerMatchSession,
  isLatestPlanOperationOwner,
} from '@/features/plan/planOperationOwnership'

export function createWorkbenchDomainActions(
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
    acceptHostModelSelection,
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
    flushDeferredActiveViewMetadata,
    scheduleDeferredActiveViewMetadata,
  } = runtime

  return {
    // -- Plan --
    setCurrentPlan: (plan) => {
      const planWorksurfacePlan = get().planWorksurfacePlan
      set({
        currentPlan: plan,
        ...(plan && planWorksurfacePlan?.id === plan.id ? { planWorksurfacePlan: plan } : {}),
      })
      persistCurrentSessionMountedPlan(plan)
    },

    setPlanWorksurfacePlan: (plan) => {
      const currentPlan = get().currentPlan
      set({
        planWorksurfacePlan: plan,
        ...(plan && currentPlan?.id === plan.id ? { currentPlan: plan } : {}),
      })
      if (plan && currentPlan?.id === plan.id) {
        persistCurrentSessionMountedPlan(plan)
      }
    },

    setPlanDocumentFocus: (focus) => {
      set({
        planDocumentFocus: {
          planId: focus.planId ?? null,
          ...(typeof focus.blockId === 'string' ? { blockId: focus.blockId } : {}),
          ...(typeof focus.source === 'string' ? { source: focus.source } : {}),
          updatedAt: Date.now(),
        },
      })
    },

    clearPlanDocumentFocus: () => {
      set({
        planDocumentFocus: {
          planId: null,
        },
      })
    },

    updatePlanFromServer: (payload, owner) => {
      const state = get()
      if (
        owner
        && (
          !isLatestPlanOperationOwner(owner)
          || !doesPlanOwnerMatchSession(owner, state)
        )
      ) {
        return
      }

      const ownerSessionId = owner?.sessionId ?? null
      const targetSession = ownerSessionId
        ? state.sessions.find((session) => session.id === ownerSessionId) ?? null
        : null
      const targetIsActive = !ownerSessionId || state.currentSessionId === ownerSessionId
      const fallbackPlan = targetIsActive
        ? state.currentPlan
        : deriveSessionMountedPlanFromMetadata(targetSession?.metadata)
      const plan = planFromServerPayload(payload, fallbackPlan)

      if (!targetIsActive && ownerSessionId) {
        persistSessionMountedPlan(ownerSessionId, plan)
        return
      }

      if (!plan) {
        set({ currentPlan: null })
        if (ownerSessionId) {
          persistSessionMountedPlan(ownerSessionId, null)
        } else {
          persistCurrentSessionMountedPlan(null)
        }
        return
      }

      set({
        currentPlan: plan,
        ...(state.planWorksurfacePlan?.id === plan.id ? { planWorksurfacePlan: plan } : {}),
      })
      if (ownerSessionId) {
        persistSessionMountedPlan(ownerSessionId, plan)
      } else {
        persistCurrentSessionMountedPlan(plan)
      }
    },

    updatePlanWorksurfaceFromServer: (payload) => {
      const state = get()
      const plan = planFromServerPayload(payload, state.planWorksurfacePlan)
      if (!plan) {
        set({ planWorksurfacePlan: null })
        return
      }

      const shouldRefreshMountedPlan = state.currentPlan?.id === plan.id
      set({
        planWorksurfacePlan: plan,
        ...(shouldRefreshMountedPlan ? { currentPlan: plan } : {}),
      })
      if (shouldRefreshMountedPlan) {
        persistCurrentSessionMountedPlan(plan)
      }
    },

    updatePlanStepStatus: (stepId, status) =>
      set((s) => {
        if (!s.currentPlan) return s;

        const steps = s.currentPlan.steps.map((step) =>
          step.id === stepId ? { ...step, status } : step,
        );

        const completedCount = steps.filter(
          (st) => st.status === 'completed',
        ).length;
        const progress =
          steps.length > 0
            ? Math.round((completedCount / steps.length) * 100)
            : 0;

        return {
          currentPlan: {
            ...s.currentPlan,
            steps,
            progress,
            updatedAt: Date.now(),
          },
        };
      }),

    addPlanStep: (title, parentStepId) =>
      set((s) => {
        if (!s.currentPlan) return s;
        // 子步骤的 index 在同级中排列
        const siblingCount = s.currentPlan.steps.filter(
          (st) => (st.parentStepId ?? undefined) === (parentStepId ?? undefined)
        ).length;
        const newStep: PlanStep = {
          id: `step-${Date.now().toString(36)}`,
          index: siblingCount,
          title,
          status: 'pending',
          description: '',
          parentStepId: parentStepId ?? undefined,
        };
        const steps = [...s.currentPlan.steps, newStep];
        const completedCount = steps.filter((st) => st.status === 'completed').length;
        const progress = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;
        return {
          currentPlan: { ...s.currentPlan, steps, progress, updatedAt: Date.now() },
        };
      }),

    removePlanStep: (stepId) =>
      set((s) => {
        if (!s.currentPlan) return s;
        // 级联删除：收集要删除的步骤及其所有子孙
        const toDelete = new Set<string>([stepId]);
        const collectDescendants = (parentId: string) => {
          for (const step of s.currentPlan!.steps) {
            if (step.parentStepId === parentId && !toDelete.has(step.id)) {
              toDelete.add(step.id);
              collectDescendants(step.id);
            }
          }
        };
        collectDescendants(stepId);

        const steps = s.currentPlan.steps.filter((st) => !toDelete.has(st.id));
        // 按父级分组重新索引
        const parentGroups = new Map<string | undefined, PlanStep[]>();
        for (const st of steps) {
          const key = st.parentStepId ?? undefined;
          if (!parentGroups.has(key)) parentGroups.set(key, []);
          parentGroups.get(key)!.push(st);
        }
        const reindexed = steps.map((st) => {
          const siblings = parentGroups.get(st.parentStepId ?? undefined) ?? [];
          const idx = siblings.indexOf(st);
          return idx !== st.index ? { ...st, index: idx } : st;
        });

        const completedCount = reindexed.filter((st) => st.status === 'completed').length;
        const progress = reindexed.length > 0 ? Math.round((completedCount / reindexed.length) * 100) : 0;
        return {
          currentPlan: { ...s.currentPlan, steps: reindexed, progress, updatedAt: Date.now() },
        };
      }),

    movePlanStep: (stepId, newParentStepId, newIndex) =>
      set((s) => {
        if (!s.currentPlan) return s;
        const step = s.currentPlan.steps.find((st) => st.id === stepId);
        if (!step) return s;

        const steps = s.currentPlan.steps.map((st) => {
          if (st.id !== stepId) return st;
          return { ...st, parentStepId: newParentStepId ?? undefined };
        });

        // 重新排序新同级
        const newSiblings = steps
          .filter((st) => st.id !== stepId && (st.parentStepId ?? undefined) === (newParentStepId ?? undefined))
          .sort((a, b) => a.index - b.index);
        const movedStep = steps.find((st) => st.id === stepId)!;
        const insertAt = newIndex != null ? Math.min(newIndex, newSiblings.length) : newSiblings.length;
        newSiblings.splice(insertAt, 0, movedStep);

        const reindexed = steps.map((st) => {
          const sibKey = st.parentStepId ?? undefined;
          if (sibKey === (newParentStepId ?? undefined)) {
            const idx = newSiblings.indexOf(st);
            return idx !== st.index ? { ...st, index: idx } : st;
          }
          return st;
        });

        // 重新排序旧同级（移除后重新编号）
        const oldParent = step.parentStepId ?? undefined;
        if (oldParent !== (newParentStepId ?? undefined)) {
          const oldSiblings = reindexed
            .filter((st) => (st.parentStepId ?? undefined) === oldParent && st.id !== stepId)
            .sort((a, b) => a.index - b.index);
          for (let i = 0; i < oldSiblings.length; i++) {
            const idx = reindexed.indexOf(oldSiblings[i]);
            if (idx >= 0 && reindexed[idx].index !== i)
              reindexed[idx] = { ...reindexed[idx], index: i };
          }
        }

        const completedCount = reindexed.filter((st) => st.status === 'completed').length;
        const progress = reindexed.length > 0 ? Math.round((completedCount / reindexed.length) * 100) : 0;
        return {
          currentPlan: { ...s.currentPlan, steps: reindexed, progress, updatedAt: Date.now() },
        };
      }),

    editAnnotation: (stepId, annotationId, content, priority) =>
      set((s) => {
        if (!s.currentPlan) return s;
        const steps = s.currentPlan.steps.map((st) => {
          if (st.id !== stepId || !st.annotations) return st;
          return {
            ...st,
            annotations: st.annotations.map((a) =>
              a.id === annotationId ? { ...a, content, priority } : a,
            ),
          };
        });
        return { currentPlan: { ...s.currentPlan, steps, updatedAt: Date.now() } };
      }),

    deleteAnnotation: (stepId, annotationId) =>
      set((s) => {
        if (!s.currentPlan) return s;
        const steps = s.currentPlan.steps.map((st) => {
          if (st.id !== stepId || !st.annotations) return st;
          // 删除目标批注及其所有回复
          return {
            ...st,
            annotations: st.annotations.filter(
              (a) => a.id !== annotationId && a.parentAnnotationId !== annotationId,
            ),
          };
        });
        return { currentPlan: { ...s.currentPlan, steps, updatedAt: Date.now() } };
      }),

    setPlanList: (plans) => set({ planList: plans }),

    setPendingPlanApproval: (approval) =>
      set({ pendingPlanApproval: approval }),

    setPendingUserQuestion: (q) => {
      if (q) {
        get().enqueuePendingUserQuestion(get().currentSessionId ?? '', q)
        return
      }
      const current = selectCurrentPendingClarification(get().pendingUserQuestionQueue)
      if (current) {
        get().removePendingUserQuestion(current.sessionId, current.request.id)
      } else {
        set({ pendingUserQuestion: null })
      }
    },

    enqueuePendingUserQuestion: (sessionId, q) =>
      set((state) => {
        const pendingUserQuestionQueue = enqueuePendingClarification(
          state.pendingUserQuestionQueue,
          sessionId,
          q,
        )
        if (pendingUserQuestionQueue === state.pendingUserQuestionQueue) return {}
        return {
          pendingUserQuestionQueue,
          pendingUserQuestion: selectCurrentPendingClarification(pendingUserQuestionQueue)?.request ?? null,
        }
      }),

    removePendingUserQuestion: (sessionId, requestId) =>
      set((state) => {
        const pendingUserQuestionQueue = removePendingClarification(
          state.pendingUserQuestionQueue,
          sessionId,
          requestId,
        )
        if (pendingUserQuestionQueue === state.pendingUserQuestionQueue) return {}
        return {
          pendingUserQuestionQueue,
          pendingUserQuestion: selectCurrentPendingClarification(pendingUserQuestionQueue)?.request ?? null,
        }
      }),

    recordClarificationResult: (sessionId, record) =>
      set((state) => ({
        clarificationResults: {
          ...state.clarificationResults,
          [pendingClarificationKey(sessionId, record.result.id)]: record,
        },
      })),

    // -- Context --
    setContextFiles: (files) => set({ contextFiles: files }),
    setContextStats: (stats) => set({ contextStats: stats }),


    // -- 模型 --
    setSelectedModel: (modelId) => {
      void selectModelPairWithPersistence(modelId, get().selectedBackendType)
    },
    setSelectedBackendType: (type) => {
      void selectModelPairWithPersistence(get().selectedModel, type)
    },
    selectModel: (compositeId) => {
      void selectModelWithPersistence(compositeId)
    },
    selectModelAndWait: (compositeId) => selectModelAfterPersistence(compositeId),
    acceptHostModelSelection,
    setAvailableModels: (models) => set({ availableModels: models }),
    setModelCatalog: (models) => set({ modelCatalog: models }),

    // -- 思维链 --
    setThinkingDisplayMode: (mode) => {
      set({ thinkingDisplayMode: mode })
      persistCurrentSessionInteractionPreferences({ thinkingDisplayMode: mode })
    },
    setThinkingTier: (tier) => {
      set({ thinkingTier: tier })
      persistCurrentSessionInteractionPreferences({ thinkingTier: tier })
    },

    // -- 附件 --
    addAttachment: (attachment) =>
      set((s) => ({
        pendingAttachments: [...s.pendingAttachments, attachment],
      })),

    removeAttachment: (id) =>
      set((s) => ({
        pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id),
      })),

    clearAttachments: () => set({ pendingAttachments: [] }),

    // -- Toast --
    addToast: (toast) =>
      set((s) => ({
        toasts: [...s.toasts, { ...toast, id: uid() }],
      })),

    removeToast: (id) =>
      set((s) => ({
        toasts: s.toasts.filter((t) => t.id !== id),
      })),

    // -- 侧栏 --
    toggleSidebar: () =>
      set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed, sidebarCollapsePreference: !s.sidebarCollapsed })),
    setSidebarCollapsed: (collapsed) =>
      set(() => ({ sidebarCollapsed: collapsed, sidebarCollapsePreference: collapsed })),

    // -- 工作区 --
    setPreferredWorkspaceCollectionId: (id) => {
      const selected = id?.trim() || null
      set({ preferredWorkspaceCollectionId: selected })
      persistCurrentSessionWorkspacePreferences({ workspaceCollectionId: selected })
    },
    setCurrentWorkspace: (workspace, options) => {
      const changeConversationRoot = options?.persistSessionPreference === true && get().currentWorkspace?.id !== workspace?.id
      set((s) => {
        if (options?.persistSessionPreference === false) {
          return { currentWorkspace: workspace }
        }

        const currentSessionId = s.currentSessionId
        if (!currentSessionId) {
          return { currentWorkspace: workspace }
        }

        const existingWorktree = s.sessionWorktrees[currentSessionId]
        if (!existingWorktree) {
          return { currentWorkspace: workspace }
        }

        const shouldDropWorktree = !workspace
          || (existingWorktree.baseWorkspaceId && existingWorktree.baseWorkspaceId !== workspace.id)
          || (existingWorktree.basePath && existingWorktree.basePath !== workspace.path)

        if (!shouldDropWorktree) {
          return { currentWorkspace: workspace }
        }

        const { [currentSessionId]: _removed, ...remainingWorktrees } = s.sessionWorktrees
        return {
          currentWorkspace: workspace,
          sessionWorktrees: remainingWorktrees,
        }
      })
      if (options?.persistSessionPreference === true) {
        if (changeConversationRoot) set({ preferredWorkspaceCollectionId: null })
        persistCurrentSessionWorkspacePreferences({ workspaceId: workspace?.id ?? null,
          ...(changeConversationRoot ? { workspaceCollectionId: null } : {}),
        })
      } else if (options?.persistSessionPreference === undefined) {
        const currentSessionId = get().currentSessionId
        if (currentSessionId) {
          persistSessionWorkContext(currentSessionId, workspace)
        }
      }
    },
    setSessionWorktree: (sessionId, workspace) =>
      set((s) => {
        if (!sessionId) {
          return s
        }
        if (!workspace) {
          const { [sessionId]: _removed, ...remainingWorktrees } = s.sessionWorktrees
          return { sessionWorktrees: remainingWorktrees }
        }
        return {
          sessionWorktrees: {
            ...s.sessionWorktrees,
            [sessionId]: workspace,
          },
        }
      }),
    setWorkspaces: (workspaces) => set({ workspaces }),
    addWorkspace: (workspace) =>
      set((s) => ({ workspaces: [...s.workspaces, workspace] })),
    setAvailableBranches: (branches) => set({ availableBranches: branches }),
    updateCurrentBranch: (branch) =>
      set((s) => ({
        currentWorkspace: s.currentWorkspace
          ? { ...s.currentWorkspace, branch }
          : null,
        workspaces: s.currentWorkspace
          ? s.workspaces.map((workspace) =>
              workspace.id === s.currentWorkspace?.id
                ? { ...workspace, branch }
                : workspace,
            )
          : s.workspaces,
      })),
    mergeCurrentWorkspaceGitStatus: (status) =>
      set((s) => ({
        currentWorkspace: s.currentWorkspace
          ? { ...s.currentWorkspace, ...status }
          : null,
        workspaces: s.currentWorkspace
          ? s.workspaces.map((workspace) =>
              workspace.id === s.currentWorkspace?.id
                ? { ...workspace, ...status }
                : workspace,
            )
          : s.workspaces,
      })),
    mergeWorkspaceGitStatus: (workspaceId, status) =>
      set((s) => ({
        currentWorkspace: s.currentWorkspace?.id === workspaceId
          ? { ...s.currentWorkspace, ...status }
          : s.currentWorkspace,
        workspaces: s.workspaces.map((workspace) =>
          workspace.id === workspaceId
            ? { ...workspace, ...status }
            : workspace,
        ),
        sessionWorktrees: Object.fromEntries(
          Object.entries(s.sessionWorktrees).map(([sessionId, workspace]) => [
            sessionId,
            workspace.id === workspaceId
              ? { ...workspace, ...status }
              : workspace,
          ]),
        ),
      })),
    openFileInWorksurface: (path, source = 'files', focus) => {
      set({
        activeView: 'files',
        filesWorksurface: {
          selectedPath: path,
          source,
          openedAt: Date.now(),
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
        },
        sessionFocus: {
          path,
          source,
          updatedAt: Date.now(),
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
        },
      })
      persistCurrentSessionWorkbenchState({
        activeView: 'files',
        sessionFocus: {
          path,
          source,
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
        },
      })
    },
    openDiffInWorksurface: (path, source = 'files', focus) => {
      set({
        activeView: 'diff',
        diffWorksurface: {
          selectedPath: path,
          source,
          openedAt: Date.now(),
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
        },
        sessionFocus: {
          path,
          source,
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
          updatedAt: Date.now(),
        },
      })
      persistCurrentSessionWorkbenchState({
        activeView: 'diff',
        sessionFocus: {
          path,
          source,
          ...(typeof focus?.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus?.endLine === 'number' ? { endLine: focus.endLine } : {}),
        },
      })
    },
    setSessionFocus: (focus) => {
      set({
        sessionFocus: {
          path: focus.path ?? null,
          ...(typeof focus.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus.endLine === 'number' ? { endLine: focus.endLine } : {}),
          ...(typeof focus.txnRef === 'string' ? { txnRef: focus.txnRef } : {}),
          ...(typeof focus.source === 'string' ? { source: focus.source } : {}),
          updatedAt: Date.now(),
        },
      })
      persistCurrentSessionWorkbenchState({
        sessionFocus: {
          path: focus.path ?? null,
          ...(typeof focus.startLine === 'number' ? { startLine: focus.startLine } : {}),
          ...(typeof focus.endLine === 'number' ? { endLine: focus.endLine } : {}),
          ...(typeof focus.txnRef === 'string' ? { txnRef: focus.txnRef } : {}),
          ...(typeof focus.source === 'string' ? { source: focus.source } : {}),
        },
      })
    },
    clearSessionFocus: () => {
      set({
        sessionFocus: {
          path: null,
        },
      })
      persistCurrentSessionWorkbenchState({
        sessionFocus: {
          path: null,
        },
      })
    },
    setChatMessageFocus: (focus) =>
      {
        const nextFocus = {
          messageId: focus.messageId ?? null,
          ...(typeof focus.toolCallId === 'string' ? { toolCallId: focus.toolCallId } : {}),
          ...(typeof focus.runtimeTraceId === 'string' ? { runtimeTraceId: focus.runtimeTraceId } : {}),
          ...(typeof focus.label === 'string' ? { label: focus.label } : {}),
          ...(typeof focus.source === 'string' ? { source: focus.source } : {}),
          updatedAt: Date.now(),
        } satisfies ChatMessageFocusState

        set({
          chatMessageFocus: nextFocus,
        })
        persistCurrentSessionWorkbenchState({
          activeView: 'chat',
          chatMessageFocus: nextFocus.messageId
            ? {
                messageId: nextFocus.messageId,
                ...(typeof nextFocus.toolCallId === 'string' ? { toolCallId: nextFocus.toolCallId } : {}),
                ...(typeof nextFocus.runtimeTraceId === 'string' ? { runtimeTraceId: nextFocus.runtimeTraceId } : {}),
                ...(typeof nextFocus.label === 'string' ? { label: nextFocus.label } : {}),
                ...(typeof nextFocus.source === 'string' ? { source: nextFocus.source } : {}),
              }
            : null,
        })
      },
    clearChatMessageFocus: () =>
      {
        set({
          chatMessageFocus: {
            messageId: null,
          },
        })
        persistCurrentSessionWorkbenchState({
          chatMessageFocus: null,
        })
      },
    setUseWorktree: (use) => {
      set({ useWorktree: use })
      persistCurrentSessionWorkspacePreferences({ useWorktree: use })
    },
    setExecEnvironment: (env) => {
      set({ execEnvironment: env })
      persistCurrentSessionWorkspacePreferences({ execEnvironment: env })
    },

    // -- Backend 状态 --
    setBackendStatus: (status) => set((state) => ({
      backendStatus: status,
      availableModels: syncCliModelAvailability(state.availableModels, status),
      modelCatalog: syncCliModelAvailability(state.modelCatalog, status),
    })),

  }
}

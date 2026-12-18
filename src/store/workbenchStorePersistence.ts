// SPDX-License-Identifier: MPL-2.0
/** Persistence codecs, recovery helpers, and initial state for the workbench store. */

import { create } from 'zustand';
import { createTranslator, detectAppLocale, normalizeLocale } from '@shared/i18n/core'
import { DEFAULT_BUILTIN_MODULES } from '@shared/extensions/builtinModules'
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
  isSessionArchiveExcluded,
  isSessionArchived,
  normalizePositiveTimestamp,
} from '@/features/sessions/sessionArchive'
import { DEEPSEEK_FALLBACK_MODEL } from '@shared/providers/providerDefaults'
import type { RendererSafeSessionMetadata } from '@shared/chat/sessionHostCommands'
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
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
  SessionInfo,
} from '@shared/chat/workbenchMessageProtocol'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import { loadRendererMessagePageCoalesced } from '@/features/sessions/sessionMessagePageRequests'
import type { PlanStep } from '@shared/plans/planProtocol'
import type {
  Plan,
  PlanUpdatePayload,
  SessionArchiveReason,
} from '@shared/chat/workbenchProtocol'
import {
  SESSION_DOMAIN_OBJECT_GRAPH_KEY,
} from '@/features/sessions/sessionDomainObjects';
import {
  SESSION_OBJECT_STATE_KEY,
} from '@/features/sessions/sessionObjectState';
import { deriveSessionRecoveryDiagnostics, formatSessionRecoveryDiagnostics } from '@/features/sessions/sessionRecovery';

function getWb(): Window['workbench'] | undefined {
  return window.workbench
}

function detectStoreLocale() {
  if (typeof document !== 'undefined') {
    const docLocale = normalizeLocale(document.documentElement?.lang)
    if (docLocale) return docLocale
  }
  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
      return detectAppLocale(navigator.languages)
    }
    return detectAppLocale(navigator.language)
  }
  return 'en-US'
}

function storeT() {
  return createTranslator(detectStoreLocale())
}

const DEFAULT_SESSION_TITLE = storeT()('chatSidebar.newChat')

function normalizeSessionArchiveReason(raw: unknown): SessionArchiveReason | undefined {
  return raw === 'manual' || raw === 'auto' ? raw : undefined
}

function isAutoArchiveCandidate(session: SessionInfo): boolean {
  return isUserFacingSession(session)
}

function getDefaultSelectableSessions(sessions: SessionInfo[]): SessionInfo[] {
  const activeUserFacing = sessions.filter((session) => isUserFacingSession(session) && !isSessionArchived(session))
  return activeUserFacing.length > 0
    ? activeUserFacing
    : sessions.filter(isUserFacingSession)
}

function resolveUserFacingSessionId(
  sessionId: string | null | undefined,
  sessionById: Map<string, SessionInfo>,
  selectableSessionIds: Set<string>,
): string | null {
  if (!sessionId) {
    return null
  }
  if (selectableSessionIds.has(sessionId)) {
    return sessionId
  }

  const session = sessionById.get(sessionId)
  const parentSessionId = session ? getSessionParentSessionId(session) : null
  return parentSessionId && selectableSessionIds.has(parentSessionId)
    ? parentSessionId
    : null
}

function withSessionArchiveState(
  session: SessionInfo,
  archivedAt: number | null,
  archiveReason?: SessionArchiveReason,
): SessionInfo {
  const metadata = session.metadata === undefined ? undefined : { ...session.metadata }
  if (archivedAt === null) {
    if (metadata) { delete metadata.archivedAt; delete metadata.archiveReason }
    const { archivedAt: _archivedAt, archiveReason: _archiveReason, ...rest } = session
    return { ...rest, ...(metadata ? { metadata: Object.keys(metadata).length ? metadata : null } : {}) }
  }

  const reason = archiveReason ?? 'manual'
  return { ...session, archivedAt, archiveReason: reason,
    ...(metadata ? { metadata: { ...metadata, archivedAt, archiveReason: reason } } : {}) }
}

function toSessionMetadata(session: Partial<SessionInfo>): RendererSafeSessionMetadata | null {
  const metadata = session.metadata ? { ...session.metadata } : {}

  // Main projects these fields to the Renderer for readback, but generic
  // session persistence must never echo them back as Renderer-owned input.
  // Main's DB boundary keeps rejecting direct injection and preserves the
  // authoritative stored values while merging the remaining metadata.
  delete metadata[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]
  delete metadata[HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]
  delete metadata[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]
  delete metadata.permissionWorkspaceRootIds
  delete metadata[PROVIDER_RUNTIME_STATE_KEY]
  delete metadata[PROVIDER_SESSION_STATE_KEY]
  delete metadata[RUNTIME_TURN_CHECKPOINT_METADATA_KEY]

  if (session.sdkSessionId) metadata.sdkSessionId = session.sdkSessionId
  if (session.parentSessionId !== undefined) metadata.parentSessionId = session.parentSessionId
  if (session.dependsOn) metadata.dependsOn = session.dependsOn
  if (session.status) metadata.status = session.status
  if (session.backendType !== undefined) metadata.backendType = session.backendType
  if (session.model) metadata.model = session.model
  if (session.taskDescription) metadata.taskDescription = session.taskDescription
  if (session.summary) metadata.summary = session.summary
  if (session.agentConfig) metadata.agentConfig = session.agentConfig
  if (session.workContext) metadata.workContext = session.workContext
  if (typeof session.archivedAt === 'number') metadata.archivedAt = session.archivedAt
  if (typeof session.pinned === 'boolean') metadata.pinned = session.pinned
  if (session.archiveReason) metadata.archiveReason = session.archiveReason
  if (typeof session.archiveExcluded === 'boolean') metadata.archiveExcluded = session.archiveExcluded

  return Object.keys(metadata).length > 0
    ? metadata as RendererSafeSessionMetadata
    : null
}

function normalizeBackendType(value: unknown): BackendType | null {
  return value === 'claude_code'
    || value === 'codex'
    || value === 'grok_build'
    || value === 'native_agent'
    ? value
    : null
}

function normalizeModelLookupId(modelId: string): string {
  return modelId.startsWith('api_deepseek::')
    ? modelId.slice('api_deepseek::'.length)
    : modelId
}

function getModelLookupAliases(modelId: string): string[] {
  const normalized = normalizeModelLookupId(modelId)
  const aliases = [normalized]
  if (normalized === 'deepseek-chat' || normalized === 'deepseek-reasoner') {
    aliases.push(DEEPSEEK_FALLBACK_MODEL)
  }
  if (normalized === DEEPSEEK_FALLBACK_MODEL) {
    aliases.push('deepseek-chat', 'deepseek-reasoner')
  }
  return [...new Set(aliases)]
}

function deriveRecoveredExecutionSelection(
  metadata: unknown,
  persistedBackendType: unknown,
  availableModels: ModelOption[],
  fallbackSelectedModel: string,
  fallbackBackendType: BackendType,
) {
  const record = metadata && typeof metadata === 'object'
    ? metadata as Record<string, unknown>
    : null
  const agentConfig = record?.agentConfig && typeof record.agentConfig === 'object'
    ? record.agentConfig as Record<string, unknown>
    : null
  const persistedExecutionRoute = readSessionExecutionRoute(record)
  const persistedBackendCandidate = persistedExecutionRoute?.backendType
    ?? record?.preferredBackendType
    ?? record?.backendType
    ?? agentConfig?.backendType
    ?? persistedBackendType
  const preferredBackendType = normalizeBackendType(persistedBackendCandidate)
  const agentModel = typeof agentConfig?.model === 'string' ? agentConfig.model : ''
  const sessionModel = persistedExecutionRoute
    ? persistedExecutionRoute.selectionId
    : typeof record?.preferredModelId === 'string'
      ? record.preferredModelId
      : typeof record?.model === 'string'
        ? record.model
        : ''
  const preferredModelId = sessionModel || agentModel

  if (
    typeof persistedBackendCandidate === 'string'
    && persistedBackendCandidate.trim()
    && !preferredBackendType
  ) {
    return {
      selectedModel: fallbackSelectedModel,
      selectedBackendType: fallbackBackendType,
    }
  }

  if (preferredModelId) {
    const resolved = resolveSelectedModelOption(
      availableModels,
      preferredModelId,
      preferredBackendType ?? fallbackBackendType,
    )
    if (resolved) {
      return {
        selectedModel: resolved.id,
        selectedBackendType: resolved.backendType,
      }
    }

    return {
      selectedModel: preferredModelId,
      selectedBackendType: preferredBackendType ?? fallbackBackendType,
    }
  }

  if (preferredBackendType) {
    return {
      selectedModel: fallbackSelectedModel,
      selectedBackendType: preferredBackendType,
    }
  }

  return {
    selectedModel: fallbackSelectedModel,
    selectedBackendType: fallbackBackendType,
  }
}

function normalizeThinkingTier(value: unknown): ThinkingTier | null {
  return value === 'off'
    || value === 'low'
    || value === 'mid'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
    ? value
    : null
}

function normalizeThinkingDisplayMode(value: unknown): ThinkingDisplayMode | null {
  return value === 'hidden' || value === 'collapsed' || value === 'expanded'
    ? value
    : null
}

function deriveRecoveredInteractionPreferences(
  metadata: unknown,
  fallback: {
    thinkingTier: ThinkingTier
    thinkingDisplayMode: ThinkingDisplayMode
  },
) {
  const record = metadata && typeof metadata === 'object'
    ? metadata as Record<string, unknown>
    : null

  return {
    thinkingTier: normalizeThinkingTier(record?.preferredThinkingTier) ?? fallback.thinkingTier,
    thinkingDisplayMode: normalizeThinkingDisplayMode(record?.preferredThinkingDisplayMode) ?? fallback.thinkingDisplayMode,
  }
}

function normalizeExecEnvironment(value: unknown): ExecEnvironment | null {
  return value === 'local' || value === 'remote'
    ? value
    : null
}

function getMetadataString(record: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null
}

function resolveWorkspaceById(
  workspaces: Workspace[],
  currentWorkspace: Workspace | null,
  workspaceId: string | null,
): Workspace | null {
  if (!workspaceId) {
    return null
  }

  return workspaces.find((workspace) => workspace.id === workspaceId)
    ?? (currentWorkspace?.id === workspaceId ? currentWorkspace : null)
}

function resolveWorkspaceFromMetadataRecord(
  record: Record<string, unknown> | null,
  workspaces: Workspace[],
  currentWorkspace: Workspace | null,
): Workspace | null {
  const resolvedPreference = resolveWorkspacePreferenceFromMetadata(record, workspaces)
  if (resolvedPreference) {
    return resolvedPreference
  }

  return resolveWorkspaceById(
    workspaces,
    currentWorkspace,
    getMetadataString(record, 'preferredWorkspaceId'),
  ) ?? currentWorkspace
}

function deriveRecoveredWorkspacePreferences(
  metadata: unknown,
  workspaces: Workspace[],
  fallback: {
    currentWorkspace: Workspace | null
    useWorktree: boolean
    execEnvironment: ExecEnvironment
  },
) {
  const record = metadata && typeof metadata === 'object'
    ? metadata as Record<string, unknown>
    : null
  // 打开已有会话时，会话所属工作区必须来自会话自身的绑定（含未登记目录的合成 ref）。
  // 只有当会话确实没有任何工作区绑定时，才回退到当前全局工作区——绝不在「会话已绑定到
  // 某个未登记目录」时静默改用全局默认工作区（这正是 runtime 收到错误 workspace 的根因）。
  const preferredWorkspace = resolveBoundWorkspaceFromMetadata(record, workspaces)
    ?? fallback.currentWorkspace

  return {
    currentWorkspace: preferredWorkspace,
    preferredWorkspaceCollectionId: getMetadataString(record, 'preferredWorkspaceCollectionId'),
    useWorktree: typeof record?.preferredUseWorktree === 'boolean'
      ? record.preferredUseWorktree
      : fallback.useWorktree,
    execEnvironment: normalizeExecEnvironment(record?.preferredExecEnvironment) ?? fallback.execEnvironment,
  }
}

function createSessionScopedResetState() {
  return {
    currentPlan: null,
    planDocumentFocus: {
      planId: null,
    } as PlanDocumentFocusState,
    pendingPlanApproval: null,
    chatPlanPanelOpen: false,
    chatContextDrawerOpen: false,
    chatWorkspaceActiveAsset: {
      path: null,
    } as ChatWorkspaceActiveAssetState,
    contextFiles: [],
    contextStats: null,
  }
}

const SESSION_CURRENT_PLAN_MOUNT_KEY = 'sessionCurrentPlanMount'

const PLAN_STATUS_VALUES = new Set<Plan['status']>([
  'draft',
  'pending_approval',
  'active',
  'paused',
  'completed',
  'archived',
])

const PLAN_STEP_STATUS_VALUES = new Set<PlanStep['status']>([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'skipped',
])

function normalizeMountedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function normalizeMountedNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseMountedPlanStep(raw: unknown): PlanStep | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Record<string, unknown>
  const id = normalizeMountedString(candidate.id)
  const title = normalizeMountedString(candidate.title)
  const status = normalizeMountedString(candidate.status)
  if (!id || !title || !status || !PLAN_STEP_STATUS_VALUES.has(status as PlanStep['status'])) {
    return null
  }

  return {
    id,
    index: normalizeMountedNumber(candidate.index) ?? 0,
    title,
    status: status as PlanStep['status'],
    ...(normalizeMountedString(candidate.description) ? { description: normalizeMountedString(candidate.description) } : {}),
    ...(normalizeMountedString(candidate.acceptanceCriteria) ? { acceptanceCriteria: normalizeMountedString(candidate.acceptanceCriteria) } : {}),
    ...(normalizeMountedString(candidate.notes) ? { notes: normalizeMountedString(candidate.notes) } : {}),
    ...(Array.isArray(candidate.affectedFiles) ? { affectedFiles: candidate.affectedFiles.filter((item): item is string => typeof item === 'string') } : {}),
    ...(Array.isArray(candidate.dependencies) ? { dependencies: candidate.dependencies.filter((item): item is string => typeof item === 'string') } : {}),
    ...(normalizeMountedNumber(candidate.priority) !== undefined ? { priority: normalizeMountedNumber(candidate.priority) } : {}),
    ...(normalizeMountedString(candidate.sourceBlockId) ? { sourceBlockId: normalizeMountedString(candidate.sourceBlockId) } : {}),
    ...(normalizeMountedString(candidate.parentStepId) ? { parentStepId: normalizeMountedString(candidate.parentStepId) } : {}),
  }
}

function parseSessionMountedPlanSnapshot(raw: unknown): Plan | null {
  if (!raw || typeof raw !== 'object') return null
  const snapshot = raw as Record<string, unknown>
  if (snapshot.version !== 1 || !snapshot.plan || typeof snapshot.plan !== 'object') {
    return null
  }

  const candidate = snapshot.plan as Record<string, unknown>
  const id = normalizeMountedString(candidate.id)
  const title = normalizeMountedString(candidate.title)
  const status = normalizeMountedString(candidate.status)
  if (!id || !title || !status || !PLAN_STATUS_VALUES.has(status as Plan['status'])) {
    return null
  }

  const steps = Array.isArray(candidate.steps)
    ? candidate.steps.map(parseMountedPlanStep).filter((step): step is PlanStep => Boolean(step))
    : []
  const progress = normalizeMountedNumber(candidate.progress)
    ?? (steps.length ? Math.round((steps.filter((step) => step.status === 'completed').length / steps.length) * 100) : 0)

  return {
    id,
    title,
    status: status as Plan['status'],
    steps,
    progress,
    createdAt: normalizeMountedNumber(candidate.createdAt) ?? Date.now(),
    updatedAt: normalizeMountedNumber(candidate.updatedAt) ?? Date.now(),
    ...(normalizeMountedString(candidate.context) ? { context: normalizeMountedString(candidate.context) } : {}),
    ...(Array.isArray(candidate.successCriteria) ? { successCriteria: candidate.successCriteria.filter((item): item is string => typeof item === 'string') } : {}),
    ...(normalizeMountedString(candidate.scope) ? { scope: normalizeMountedString(candidate.scope) } : {}),
    ...(normalizeMountedString(candidate.source) ? { source: normalizeMountedString(candidate.source) } : {}),
    ...(normalizeMountedString(candidate.sessionId) ? { sessionId: normalizeMountedString(candidate.sessionId) } : {}),
    ...(normalizeMountedString(candidate.projectPath) ? { projectPath: normalizeMountedString(candidate.projectPath) } : {}),
  }
}

function deriveSessionMountedPlanFromMetadata(metadata: unknown): Plan | null {
  const record = metadata && typeof metadata === 'object'
    ? metadata as Record<string, unknown>
    : null
  return parseSessionMountedPlanSnapshot(record?.[SESSION_CURRENT_PLAN_MOUNT_KEY])
}

function toSessionMountedPlanSnapshot(plan: Plan) {
  const { document: _document, ...planWithoutDocument } = plan
  return {
    version: 1 as const,
    updatedAt: Date.now(),
    plan: {
      ...planWithoutDocument,
      steps: plan.steps.map((step) => ({ ...step })),
    },
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

function applyAutoArchivePolicy(
  sessions: SessionInfo[], autoArchiveDays: number | null | undefined, excludedSessionIds: Set<string>,
): { sessionId: string }[] {
  if (!autoArchiveDays || autoArchiveDays <= 0) return []
  const cutoff = Date.now() - autoArchiveDays * DAY_MS
  return sessions.filter(session => !excludedSessionIds.has(session.id)
    && !isSessionArchived(session) && !isSessionArchiveExcluded(session) && isAutoArchiveCandidate(session)
    && Math.max(session.updatedAt, session.lastMessageAt ?? session.updatedAt) < cutoff)
    .map(session => ({ sessionId: session.id }))
}

function updateSessionById(
  sessions: SessionInfo[],
  sessionId: string,
  updater: (session: SessionInfo) => SessionInfo,
): SessionInfo[] {
  const sessionIndex = sessions.findIndex((session) => session.id === sessionId)
  if (sessionIndex < 0) {
    return sessions
  }

  const currentSession = sessions[sessionIndex]!
  const nextSession = updater(currentSession)
  if (nextSession === currentSession) {
    return sessions
  }

  const nextSessions = sessions.slice()
  nextSessions[sessionIndex] = nextSession
  return nextSessions
}

function persistLastSessionId(sessionId: string | null): void {
  getWb()?.setLastSessionId?.(sessionId)
}

function getSessionListSortTimestamp(session: Pick<SessionInfo, 'updatedAt' | 'lastMessageAt'>): number {
  return typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt) && session.lastMessageAt > 0
    ? session.lastMessageAt
    : session.updatedAt
}

const INTERRUPTED_TOOL_RESULT = 'Tool execution was interrupted before completion.';

function planFromServerPayload(payload: PlanUpdatePayload, fallbackPlan: Plan | null): Plan | null {
  const rawSteps = Array.isArray(payload.steps) ? payload.steps : []
  if (rawSteps.length === 0 && !payload.metadata) {
    return null
  }

  const now = Date.now()
  const meta = payload.metadata
  const steps: PlanStep[] = rawSteps.map((s) => ({
    id: s.id,
    index: s.index,
    title: s.title,
    status: s.status,
    description: s.description,
    affectedFiles: s.affectedFiles,
    targetRefs: s.targetRefs,
    contextRefs: s.contextRefs,
    verificationRefs: s.verificationRefs,
    acceptanceCriteria: s.acceptanceCriteria,
    dependencies: s.dependencies,
    notes: s.notes,
    priority: s.priority,
    parentStepId: s.parentStepId ?? undefined,
    sourceBlockId: s.sourceBlockId,
    annotations: s.annotations,
  }))
  const completedCount = steps.filter((s) => s.status === 'completed').length
  const progress = steps.length > 0
    ? Math.round((completedCount / steps.length) * 100)
    : 0

  return {
    id: meta?.id ?? fallbackPlan?.id ?? 'unknown',
    title: meta?.title ?? fallbackPlan?.title ?? 'Plan',
    status:
      (meta?.status as Plan['status']) ??
      fallbackPlan?.status ??
      'active',
    steps,
    progress,
    createdAt: meta?.createdAt
      ? new Date(meta.createdAt).getTime()
      : fallbackPlan?.createdAt ?? now,
    updatedAt: meta?.updatedAt
      ? new Date(meta.updatedAt).getTime()
      : now,
    context: payload.context,
    successCriteria: payload.successCriteria,
    document: payload.document,
    scope: meta?.scope,
    source: meta?.source,
    sessionId: meta?.sessionId,
    projectPath: meta?.projectPath,
    projectRef: meta?.projectRef,
    runPosture: meta?.runPosture,
    workContext: meta?.workContext,
    persistence: meta?.persistence,
    ownerRef: meta?.ownerRef,
    targetRefs: meta?.targetRefs,
    contextRefs: meta?.contextRefs,
    verificationRefs: meta?.verificationRefs,
    writeBackCandidates: meta?.writeBackCandidates,
  }
}

function recoverInterruptedToolCalls(toolCalls: ChatMessage['toolCalls']): ChatMessage['toolCalls'] {
  if (!Array.isArray(toolCalls)) {
    return toolCalls
  }

  let changed = false
  const recoveredToolCalls = toolCalls.map((toolCall) => {
    if (toolCall.status !== 'running' && toolCall.status !== 'pending') {
      return toolCall
    }
    changed = true
    return {
      ...toolCall,
      status: 'failed' as const,
      result: toolCall.result || INTERRUPTED_TOOL_RESULT,
    }
  })

  return changed ? recoveredToolCalls : toolCalls
}

export function recoverIncompletePersistedMessages(messages: ChatMessage[]): {
  messages: ChatMessage[];
  recovered: boolean;
} {
  let nextMessages: ChatMessage[] | null = null

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role !== 'assistant' || message.isComplete !== false) {
      continue
    }

    if (!nextMessages) {
      nextMessages = messages.slice()
    }
    const toolCalls = recoverInterruptedToolCalls(message.toolCalls)
    nextMessages[index] = {
      ...message,
      isComplete: true,
      toolCalls,
      meta: {
        ...(message.meta ?? {}),
        turnInterruption: {
          status: 'interrupted',
          reason: 'host_restart',
        },
      },
    }
  }

  return nextMessages
    ? { messages: nextMessages, recovered: true }
    : { messages, recovered: false }
}

function createMessageHistoryPageState(
  messages: ChatMessage[],
  hasMore: boolean,
  page?: Pick<
    RendererMessagePage,
    'historyRevision' | 'firstHistorySequence' | 'lastHistorySequence' | 'rewindStatus'
  >,
): MessageHistoryPageState {
  return {
    hasMore,
    loading: false,
    oldestMessageId: messages[0]?.id ?? null,
    ...(page?.rewindStatus !== undefined ? { rewindStatus: page.rewindStatus } : {}),
    ...(Number.isSafeInteger(page?.historyRevision) && page!.historyRevision! >= 0
      ? { historyRevision: page!.historyRevision }
      : {}),
    ...(Number.isSafeInteger(page?.firstHistorySequence) && page!.firstHistorySequence! > 0
      ? { firstHistorySequence: page!.firstHistorySequence }
      : { firstHistorySequence: null }),
    ...(Number.isSafeInteger(page?.lastHistorySequence) && page!.lastHistorySequence! > 0
      ? { lastHistorySequence: page!.lastHistorySequence }
      : { lastHistorySequence: null }),
  }
}

async function loadPersistedMessagePage(
  wb: Window['workbench'],
  sessionId: string,
  input: { limit: number; beforeMessageId?: string | null },
): Promise<{ messages: ChatMessage[]; history: MessageHistoryPageState }> {
  if (!wb?.loadMessagePage) {
    throw new Error('Authoritative message page bridge is unavailable.')
  }

  const page = await loadRendererMessagePageCoalesced(wb, {
    sessionId,
    limit: input.limit,
    beforeMessageId: input.beforeMessageId ?? null,
  })
  const messages = Array.isArray(page?.messages) ? page.messages : []
  return {
    messages,
    history: createMessageHistoryPageState(messages, Boolean(page?.hasMore), page),
  }
}

export function resolveSelectedModelOption(
  availableModels: ModelOption[],
  selectedModel: string,
  backendType?: BackendType | null,
): ModelOption | undefined {
  const byCompositeId = availableModels.find((m) => m.id === selectedModel)
  if (byCompositeId) return byCompositeId

  if (!selectedModel) return undefined

  const selectedModelAliases = getModelLookupAliases(selectedModel)
  const channelPrefix = selectedModel.includes('::') ? selectedModel.slice(0, selectedModel.indexOf('::') + 2) : undefined
  const fallbackCandidates = availableModels.filter((m) => {
    if (channelPrefix && !m.id.startsWith(channelPrefix)) return false
    if (!selectedModelAliases.includes(m.modelId)) return false
    if (!backendType) return true
    return m.backendType === backendType
  }).sort((left, right) => {
    const leftRank = selectedModelAliases.indexOf(left.modelId)
    const rightRank = selectedModelAliases.indexOf(right.modelId)
    return leftRank - rightRank
  })

  if (fallbackCandidates.length === 0) return undefined

  // A legacy bare ID carries no provider/channel identity. Never guess between
  // multiple channels offering the same model, even when only one is available.
  const channels = new Set(fallbackCandidates.map((model) => (
    model.id.includes('::') ? model.id.slice(0, model.id.indexOf('::'))
      : `${model.channelType}:${model.providerId ?? model.channelName}`
  )))
  if (channels.size > 1) return undefined

  return fallbackCandidates.find((m) => m.available) ?? fallbackCandidates[0]
}

function syncCliModelAvailability(
  availableModels: ModelOption[],
  backendStatus: BackendStatusSnapshot,
): ModelOption[] {
  const availabilityByBackend = new Map<BackendType, boolean>()

  for (const backend of backendStatus.backends) {
    if (
      backend.id === 'claude_code'
      || backend.id === 'codex'
    ) {
      availabilityByBackend.set(backend.id, backend.available)
    }
  }

  if (availabilityByBackend.size === 0) return availableModels

  let changed = false
  const nextModels = availableModels.map((model) => {
    if (model.channelType !== 'cli') return model
    const nextAvailable = availabilityByBackend.get(model.backendType)
    if (nextAvailable === undefined || model.available === nextAvailable) return model
    changed = true
    return { ...model, available: nextAvailable }
  })

  return changed ? nextModels : availableModels
}

export function resolveEffectiveWorkspace(
  state: Pick<WorkbenchState, 'currentWorkspace' | 'currentSessionId' | 'sessionWorktrees' | 'useWorktree' | 'execEnvironment'>,
): Workspace | null {
  if (!state.useWorktree || state.execEnvironment !== 'local') {
    return state.currentWorkspace
  }

  const sessionId = state.currentSessionId
  if (!sessionId) {
    return state.currentWorkspace
  }

  return state.sessionWorktrees[sessionId] ?? state.currentWorkspace
}

/** 默认模型列表 — 当桌面桥接尚未连接时的初始列表 */
const defaultModels: ModelOption[] = [
  {
    id: 'default::sonnet',
    modelId: 'sonnet',
    name: 'Claude Sonnet',
    provider: 'Anthropic',
    providerId: 'anthropic',
    channelName: 'Anthropic API',
    channelType: 'api',
    backendType: 'native_agent',
    available: false,
    supportsThinking: true,
  },
];

const MESSAGE_PROJECTION_SYNC_DELAY_MS = 400
const MESSAGE_PROJECTION_IDLE_TIMEOUT_MS = 1200
const ACTIVE_VIEW_METADATA_IDLE_TIMEOUT_MS = 1500
const INITIAL_MESSAGE_PAGE_SIZE = RENDERER_MESSAGE_PAGE_SIZE
const OLDER_MESSAGE_PAGE_SIZE = RENDERER_MESSAGE_PAGE_SIZE

export type StoreIdleCallbackDeadline = {
  didTimeout: boolean
  timeRemaining: () => number
}

export type StoreWindowWithIdleCallback = Window & typeof globalThis & {
  requestIdleCallback?: (
    callback: (deadline: StoreIdleCallbackDeadline) => void,
    options?: { timeout?: number },
  ) => number
  cancelIdleCallback?: (handle: number) => void
}

// ---------------------------------------------------------------------------
// 初始值
// ---------------------------------------------------------------------------

export const initialState: WorkbenchState = {
  connectionStatus: 'disconnected',
  reconnectAttempt: 0,
  currentSessionId: null,
  sessions: [],
  messages: [],
  messagesBySession: {},
  messageHistoryBySession: {},
  activeView: 'chat',
  chatPlanPanelOpen: false,
  chatContextDrawerOpen: false,
  workbenchPanel: {
    open: false,
    sessionId: null,
    ledgerSessionId: null,
    tabs: [],
    activeSurface: null,
    expandedSurface: null,
    placement: 'docked',
    dockWidth: 420,
    floatingBounds: { x: 160, y: 80, width: 420, height: 520 },
  },
  ledgerDialog: {
    open: false,
    scope: 'chat',
    collectionId: null,
    sessionId: null,
    primarySessionId: null,
    sideSessionId: null,
    primaryKindLabel: null,
  },
  chatWorkspaceActiveAsset: {
    path: null,
  },
  currentPlan: null,
  planWorksurfacePlan: null,
  planDocumentFocus: {
    planId: null,
  },
  planList: [],
  pendingPlanApproval: null,
  pendingUserQuestionQueue: createEmptyPendingClarificationQueue(),
  pendingUserQuestion: null,
  clarificationResults: {},
  contextFiles: [],
  contextStats: null,
  selectedModel: 'default::sonnet',
  selectedBackendType: 'native_agent' as BackendType,
  availableModels: defaultModels,
  modelCatalog: defaultModels,
  thinkingDisplayMode: 'collapsed',
  thinkingTier: 'high',
  pendingAttachments: [],
  toasts: [],
  sidebarCollapsed: false,
  sidebarCollapsePreference: null,
  builtinModules: DEFAULT_BUILTIN_MODULES,
  currentWorkspace: null,
  sessionWorktrees: {},
  workspaces: [],
  availableBranches: [],
  filesWorksurface: {
    selectedPath: null,
  },
  diffWorksurface: {
    selectedPath: null,
  },
  sessionFocus: {
    path: null,
  },
  chatMessageFocus: {
    messageId: null,
  },
  useWorktree: false,
  preferredWorkspaceCollectionId: null,
  execEnvironment: 'local',
  backendStatus: null,
};

// ---------------------------------------------------------------------------
// UID 生成
// ---------------------------------------------------------------------------

function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export const workbenchStorePersistence = {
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
}

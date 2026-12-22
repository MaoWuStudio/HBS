// SPDX-License-Identifier: MPL-2.0
import { readChatModelSpeedTier } from '@/features/chat/models/modelSelectorPreferences'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { redactSensitiveReadbackText } from '@shared/runtime/readback/runtimeReadbackRedaction'
import type {
  RuntimeCommandLifecycleSnapshot,
  RuntimeCommandWaitControls,
} from '@/features/runtime/runtimeCommandPresentation'
import type { ConversationContextBeforeSendInput } from '@/features/chat/context/conversationContext'
import type {
  RuntimeTaskCenterOutputState as RuntimeTaskCenterPanelOutputState,
} from '@/features/runtime/runtimeTaskCenterPresentation'
import { sendChatMessage } from '@/app/workbenchBridge'
import { CHAT_USER_TURN_DRAFT_VERSION } from '@shared/chat/chatUserTurnDraft'
import {
  shouldShowRuntimeTaskNotificationInChat,
  type RuntimeTaskNotification,
  type RuntimeTaskNotificationPriority,
} from '@/features/runtime/runtimeTaskNotifications'
import type { ConversationContextMetadata } from '@/features/chat/context/conversationContext'
import {
  PROVIDER_NEUTRAL_COMMAND_TASK_BRIDGE_EVENT,
  RUNTIME_COMMAND_TASK_BRIDGE_EVENT,
  RUNTIME_TASK_NOTIFICATION_BRIDGE_EVENT,
  getProviderNeutralCommandTaskBridgeDetail,
  getRuntimeCommandTaskBridgeDetail,
  getRuntimeTaskNotificationBridgeDetail,
} from '@/features/runtime/runtimeBridgeEvents'
import {
  buildRuntimeTaskCenterProjection,
  projectProviderNeutralLifecycleFromTaskCenter,
  type RuntimeTaskCenterTask,
} from '@/features/runtime/runtimeTaskCenterProjection'
import { resolveRuntimeTaskActiveTurnTokens } from '@/features/runtime/runtimeTaskActiveCardProjection'
import {
  applyProviderRuntimeTaskCenterOutputResponse,
  beginProviderRuntimeTaskCenterOutputRequest,
  createRuntimeTaskCenterOutputScope,
  failProviderRuntimeTaskCenterOutputRequest,
  initializeLegacyRuntimeTaskCenterOutput,
  initializeProviderRuntimeTaskCenterOutput,
  type RuntimeTaskCenterOutputEntry,
} from '@/features/runtime/runtimeTaskCenterOutputState'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { activateVisibilityOwnedResource } from '@/shared/visibilityOwnedResource'
import { useWorkbenchStore } from '@/store'
import type { resolveSelectedModelOption } from '@/store'
import type { useI18n } from '@/i18n/I18nProvider'

const RUNTIME_TASK_NOTIFICATION_POLL_MS = 10_000
const RUNTIME_TASK_NOTIFICATION_IDLE_POLL_MS = 30_000
const RUNTIME_COMMAND_TASK_POLL_MS = 5000
const RUNTIME_COMMAND_TASK_IDLE_POLL_MS = 15_000
const RUNTIME_FOREGROUND_NOTICE_MS = 2000
const CHAT_STARTUP_IDLE_TIMEOUT_MS = 1200
const CHAT_STARTUP_FALLBACK_DELAY_MS = 120
// Match the Main queue's 1,000 retained notifications so an item cannot
// reappear or toast twice merely because its Renderer-side marker was evicted.
const RUNTIME_TASK_NOTIFICATION_ID_CACHE_ENTRIES = 1_024
const RUNTIME_TASK_CENTER_OUTPUT_CACHE_ENTRIES = 32

type WorkbenchState = ReturnType<typeof useWorkbenchStore.getState>
type Translate = ReturnType<typeof useI18n>['t']
type SelectedModelOption = ReturnType<typeof resolveSelectedModelOption>

type IdleCallbackDeadline = {
  didTimeout: boolean
  timeRemaining: () => number
}

type WindowWithIdleCallback = Window & typeof globalThis & {
  requestIdleCallback?: (callback: (deadline: IdleCallbackDeadline) => void, options?: { timeout?: number }) => number
  cancelIdleCallback?: (handle: number) => void
}

type RuntimeCommandTaskStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'orphaned_unconfirmed'

interface RuntimeCommandTaskSnapshot {
  taskId: string
  command: string
  workspacePath: string
  sessionId?: string
  status: RuntimeCommandTaskStatus
  pid?: number
  startedAt: string
  completedAt?: string
  durationMs: number
  backgrounded: boolean
  exitCode?: number | null
  signal?: string | null
  logPath: string
  outputBytes: number
  maxOutputPreviewBytes?: number
  previewBytes?: number
  previewTruncated?: boolean
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
  producedOutputBytes?: number
  localEvidenceTruncated?: boolean
  outputTruncated?: boolean
  outputLines?: number
  outputTail?: string
  reasonCode?: string
  message?: string
  foregroundTimeoutMs: number
  timeoutMs: number
  stallWatchdogMs: number
  maxOutputBytes: number
  lastOutputAt?: string
}

interface ChatRuntimeTaskControllerInput {
  visible: boolean
  messages?: WorkbenchState['messages']
  isGenerating: boolean
  currentSessionId: WorkbenchState['currentSessionId']
  workspacePath: string | null | undefined
  connectionStatus: WorkbenchState['connectionStatus']
  addToast: WorkbenchState['addToast']
  t: Translate
  selectedBackendType: WorkbenchState['selectedBackendType']
  selectedModel: WorkbenchState['selectedModel']
  currentModel: SelectedModelOption
  thinkingTier: WorkbenchState['thinkingTier']
  getConversationContextBeforeSend: (
    input: ConversationContextBeforeSendInput,
  ) => ConversationContextMetadata | null
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function scheduleAfterFirstVisiblePaint(callback: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined
  }

  let disposed = false
  let idleId: number | undefined
  let frameId: number | undefined
  let timeoutId: number | undefined
  const idleWindow = window as WindowWithIdleCallback

  const cancelScheduledWork = () => {
    if (idleId !== undefined && typeof idleWindow.cancelIdleCallback === 'function') {
      idleWindow.cancelIdleCallback(idleId)
      idleId = undefined
    }
    if (frameId !== undefined && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(frameId)
      frameId = undefined
    }
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId)
      timeoutId = undefined
    }
  }

  const run = () => {
    if (!disposed) {
      callback()
    }
  }

  const schedule = () => {
    if (disposed || isDocumentHidden()) {
      return
    }
    if (typeof idleWindow.requestIdleCallback === 'function') {
      idleId = idleWindow.requestIdleCallback(run, { timeout: CHAT_STARTUP_IDLE_TIMEOUT_MS })
      return
    }
    if (typeof window.requestAnimationFrame === 'function') {
      frameId = window.requestAnimationFrame(() => {
        timeoutId = window.setTimeout(run, CHAT_STARTUP_FALLBACK_DELAY_MS)
      })
      return
    }
    timeoutId = window.setTimeout(run, CHAT_STARTUP_FALLBACK_DELAY_MS)
  }

  const handleVisibilityChange = () => {
    if (!isDocumentHidden()) {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      schedule()
    }
  }

  if (isDocumentHidden()) {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  } else {
    schedule()
  }

  return () => {
    disposed = true
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    cancelScheduledWork()
  }
}

function normalizeRuntimeScopePath(value: string | null | undefined) {
  return value?.trim().replace(/\\/g, '/').replace(/[\\/]+$/g, '').toLowerCase() ?? ''
}

function runtimeTaskNotificationMatchesChatScope(
  item: RuntimeTaskNotification,
  currentSessionId: string | null,
  workspacePath: string | null | undefined,
) {
  if (!currentSessionId) {
    return false
  }
  if (item.sessionId && item.sessionId !== currentSessionId) {
    return false
  }
  const itemWorkspacePath = normalizeRuntimeScopePath(item.workspacePath)
  const currentWorkspacePath = normalizeRuntimeScopePath(workspacePath)
  return !itemWorkspacePath || !currentWorkspacePath || itemWorkspacePath === currentWorkspacePath
}

function runtimeCommandTaskMatchesChatScope(
  task: RuntimeCommandTaskSnapshot,
  currentSessionId: string | null,
  workspacePath: string | null | undefined,
) {
  if (!currentSessionId) {
    return false
  }
  if (task.sessionId && task.sessionId !== currentSessionId) {
    return false
  }
  const taskWorkspacePath = normalizeRuntimeScopePath(task.workspacePath)
  const currentWorkspacePath = normalizeRuntimeScopePath(workspacePath)
  return !taskWorkspacePath || !currentWorkspacePath || taskWorkspacePath === currentWorkspacePath
}

function isTerminalRuntimeCommandStatus(status: RuntimeCommandTaskStatus) {
  return status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'orphaned_unconfirmed'
}

function canMoveRuntimeCommandToBackground(task: RuntimeCommandTaskSnapshot) {
  return task.status === 'running' && !task.backgrounded
}

function getRuntimeCommandElapsedMs(task: RuntimeCommandTaskSnapshot) {
  const startedAtMs = Date.parse(task.startedAt)
  const liveDurationMs = Number.isFinite(startedAtMs) && !isTerminalRuntimeCommandStatus(task.status)
    ? Date.now() - startedAtMs
    : 0
  return Math.max(0, task.durationMs, liveDurationMs)
}

function shouldShowRuntimeCommandTaskInChat(task: RuntimeCommandTaskSnapshot) {
  if (isTerminalRuntimeCommandStatus(task.status)) {
    return false
  }
  if (task.status === 'backgrounded' || task.status === 'blocked' || task.backgrounded) {
    return true
  }
  return task.status === 'running'
    && getRuntimeCommandElapsedMs(task) >= RUNTIME_FOREGROUND_NOTICE_MS
}

function getRuntimeCommandTaskSnapshotKey(task: RuntimeCommandTaskSnapshot) {
  return [
    task.taskId,
    task.startedAt,
    task.sessionId,
    task.workspacePath,
    task.command,
    task.status,
    task.backgrounded ? '1' : '0',
    task.durationMs,
    task.outputBytes,
    task.previewBytes ?? '',
    task.previewTruncated ? 'preview-truncated' : '',
    task.stdoutPreviewTruncated ? 'stdout-preview-truncated' : '',
    task.stderrPreviewTruncated ? 'stderr-preview-truncated' : '',
    task.outputTailPreviewTruncated ? 'tail-preview-truncated' : '',
    task.producedOutputBytes ?? '',
    task.localEvidenceTruncated ? 'evidence-truncated' : '',
    task.outputTruncated ? 'output-truncated' : '',
    task.outputLines ?? '',
    task.completedAt ?? '',
    task.lastOutputAt ?? '',
    task.outputTail ?? '',
    task.reasonCode ?? '',
  ].join('|')
}

function areRuntimeCommandTaskSnapshotsEqual(
  left: RuntimeCommandTaskSnapshot[],
  right: RuntimeCommandTaskSnapshot[],
) {
  if (left.length !== right.length) {
    return false
  }
  return left.every((task, index) => getRuntimeCommandTaskSnapshotKey(task) === getRuntimeCommandTaskSnapshotKey(right[index]!))
}

function getRuntimeCommandLifecycleSnapshotKey(task: RuntimeCommandLifecycleSnapshot) {
  return [
    task.taskId,
    task.status,
    task.description ?? '',
    task.createdAt ?? '',
    task.updatedAt ?? '',
    task.exitCode ?? '',
    task.reasonCode ?? '',
    task.message ?? '',
    JSON.stringify(task.historicalResult ?? null),
    task.historyError ?? '',
  ].join('|')
}

function areRuntimeCommandLifecycleSnapshotsEqual(
  left: readonly RuntimeCommandLifecycleSnapshot[],
  right: readonly RuntimeCommandLifecycleSnapshot[],
) {
  if (left.length !== right.length) return false
  return left.every(
    (task, index) => getRuntimeCommandLifecycleSnapshotKey(task)
      === getRuntimeCommandLifecycleSnapshotKey(right[index]!),
  )
}

function sortRuntimeTaskNotifications(left: RuntimeTaskNotification, right: RuntimeTaskNotification) {
  const priorityRank: Record<RuntimeTaskNotificationPriority, number> = { now: 0, next: 1, later: 2 }
  const priorityDiff = priorityRank[left.priority] - priorityRank[right.priority]
  if (priorityDiff !== 0) return priorityDiff
  return right.createdAt.localeCompare(left.createdAt)
}

function getRuntimeTaskNotificationSnapshotKey(item: RuntimeTaskNotification) {
  return [
    item.id,
    item.priority,
    item.kind,
    item.status ?? '',
    item.taskId ?? '',
    item.title ?? '',
    item.message ?? '',
    item.createdAt,
  ].join('|')
}

function areRuntimeTaskNotificationSnapshotsEqual(
  left: RuntimeTaskNotification[],
  right: RuntimeTaskNotification[],
) {
  if (left.length !== right.length) {
    return false
  }
  return left.every((item, index) => getRuntimeTaskNotificationSnapshotKey(item) === getRuntimeTaskNotificationSnapshotKey(right[index]!))
}

function buildRuntimeTaskHandlingPrompt(item: RuntimeTaskNotification) {
  if (String(item.status) === 'cancelled') {
    return [
      'Runtime received a background-command cancellation notification.',
      'Reply with exactly one short, natural sentence confirming the command has stopped.',
      'If the conversation is in Chinese, answer in Chinese.',
      'Do not mention task ids, notification ids, session ids, log paths, output tails, byte counts, line counts, or debug details.',
      item.kind ? `notification_kind=${item.kind}` : '',
    ].filter(Boolean).join('\n')
  }
  return [
    '请根据 Runtime 刚收到的后台任务通知，自然补一句当前状态。',
    item.status === 'cancelled'
      ? '如果任务是用户手动停止，只用一句话确认已经停止；不要展开调试细节。'
      : '请说明最终状态、关键结果、是否需要下一步；保持简短。',
    '不要复述 taskId、notification id、session id、logPath、日志 tail、字节数或行数；这些默认留在 Runtime 调控面板。',
    item.status ? `通知状态：${item.status}` : '',
    item.kind ? `通知类型：${item.kind}` : '',
  ].filter(Boolean).join('\n')
}

export function useChatRuntimeTaskController({
  visible,
  messages,
  isGenerating,
  currentSessionId,
  workspacePath,
  connectionStatus,
  addToast,
  t,
  selectedBackendType,
  selectedModel,
  currentModel,
  thinkingTier,
  getConversationContextBeforeSend,
}: ChatRuntimeTaskControllerInput) {
  const [runtimeTaskCenterOpen, setRuntimeTaskCenterOpen] = useState(false)
  const dismissedRuntimeTaskNotificationIdsRef = useRef(
    new BoundedLruMap<string, true>(RUNTIME_TASK_NOTIFICATION_ID_CACHE_ENTRIES),
  )
  const runtimeTaskCenterOutputGenerationRef = useRef(0)
  const runtimeTaskHistoryClearRequestRef = useRef(0)
  const removedTaskIdsRef = useRef(new Set<string>())
  const taskListGenerationRef = useRef(0)
  const historyRemovalsPendingRef = useRef(0)
  const runtimeTaskCenterOutputEntriesRef = useRef(
    new BoundedLruMap<string, RuntimeTaskCenterOutputEntry>(RUNTIME_TASK_CENTER_OUTPUT_CACHE_ENTRIES),
  )
  const [runtimeCommandTasks, setRuntimeCommandTasks] = useState<RuntimeCommandTaskSnapshot[]>([])
  const [runtimeCommandLifecycle, setRuntimeCommandLifecycle] = useState<
    readonly RuntimeCommandLifecycleSnapshot[]
  >([])
  const [runtimeCommandTaskActionId, setRuntimeCommandTaskActionId] = useState<string | null>(null)
  const [providerNeutralTaskActionKey, setProviderNeutralTaskActionKey] = useState<string | null>(null)
  const [providerNeutralTaskHistoryClearBusy, setProviderNeutralTaskHistoryClearBusy] = useState(false)
  const [runtimeTaskNotifications, setRuntimeTaskNotifications] = useState<RuntimeTaskNotification[]>([])
  const [runtimeTaskNotificationHandlingId, setRuntimeTaskNotificationHandlingId] = useState<string | null>(null)
  const [runtimeTaskCenterOutputEntries, setRuntimeTaskCenterOutputEntries] = useState<
    Record<string, RuntimeTaskCenterOutputEntry>
  >({})
  const runtimeTaskCenterTasks = useMemo(() => buildRuntimeTaskCenterProjection({
    legacyTasks: runtimeCommandTasks,
    providerNeutralTasks: runtimeCommandLifecycle,
  }), [runtimeCommandLifecycle, runtimeCommandTasks])
  // Studio can be bound to a different session than the main chat. Keep stop
  // decisions tied to this controller's committed scope and latest task list.
  const confirmStop = useScopedConfirmation({
    visible, currentSessionId, workspacePath, runtimeCommandTasks, runtimeTaskCenterTasks,
    runtimeCommandTaskActionId, providerNeutralTaskActionKey,
  })
  const stoppingTasks = useRef(new Set<string>())
  const activeRuntimeTaskCount = useMemo(
    () => runtimeTaskCenterTasks.filter((task) => task.section === 'active').length,
    [runtimeTaskCenterTasks],
  )
  const runtimeCommandLifecycleForMessageList = useMemo(
    () => projectProviderNeutralLifecycleFromTaskCenter(runtimeTaskCenterTasks),
    [runtimeTaskCenterTasks],
  )
  // The default workbench only observes the derived scalar. Text deltas must
  // not invalidate the shell merely because the history array was replaced.
  const observedTurnTokens = useWorkbenchStore(state => messages ? undefined : resolveRuntimeTaskActiveTurnTokens(state.messages, runtimeTaskCenterTasks))
  const runtimeTaskActiveTurnTokens = useMemo(
    () => messages ? resolveRuntimeTaskActiveTurnTokens(messages, runtimeTaskCenterTasks) : observedTurnTokens,
    [messages, observedTurnTokens, runtimeTaskCenterTasks],
  )
  const runtimeTaskCenterPanelTasks = useMemo(
    () => runtimeTaskCenterTasks.map((task) => (
      task.source === 'legacy_runtime_command'
        ? { ...task, canCancel: false }
        : task
    )),
    [runtimeTaskCenterTasks],
  )
  const runtimeTaskCenterOutputStateByTaskKey = useMemo(() => {
    const outputStates: Record<string, RuntimeTaskCenterPanelOutputState> = {}
    const sessionId = currentSessionId?.trim()
    const currentWorkspacePath = workspacePath?.trim()
    if (!sessionId || !currentWorkspacePath) {
      return outputStates
    }
    for (const task of runtimeTaskCenterPanelTasks) {
      const entry = runtimeTaskCenterOutputEntries[task.key]
      if (!entry) {
        continue
      }
      let currentScopeKey: string
      try {
        currentScopeKey = createRuntimeTaskCenterOutputScope({
          sessionId,
          workspacePath: currentWorkspacePath,
          taskKey: task.key,
          generation: entry.scope.generation,
        }).key
      } catch {
        continue
      }
      if (entry.scope.key !== currentScopeKey) {
        continue
      }
      outputStates[task.key] = {
        status: entry.state.error
          ? 'error'
          : entry.state.loading && !entry.state.settled
            ? 'loading'
            : 'ready',
        content: entry.state.content,
        hasMore: entry.state.hasMore,
        truncated: entry.state.truncated,
        previewOnly: entry.state.previewOnly,
      }
    }
    return outputStates
  }, [
    currentSessionId,
    workspacePath,
    runtimeTaskCenterOutputEntries,
    runtimeTaskCenterPanelTasks,
  ])

  const refreshProviderNeutralCommandTasks = useCallback(async () => {
    const currentWorkspacePath = workspacePath?.trim()
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (!currentSessionId || !currentWorkspacePath || !wb?.listProviderNeutralCommandTasks) {
      setRuntimeCommandLifecycle((current) => current.length === 0 ? current : [])
      return [] as RuntimeCommandLifecycleSnapshot[]
    }
    const requestSessionId = currentSessionId
    const requestWorkspacePath = currentWorkspacePath
    const generation = taskListGenerationRef.current
    const tasks = await wb.listProviderNeutralCommandTasks({
      sessionId: requestSessionId,
      workspacePath: requestWorkspacePath,
      limit: 100,
    })
    const latestState = useWorkbenchStore.getState()
    if (
      generation !== taskListGenerationRef.current
      || latestState.currentSessionId !== requestSessionId
      || normalizeRuntimeScopePath(latestState.currentWorkspace?.path) !== normalizeRuntimeScopePath(requestWorkspacePath)
    ) {
      return [] as RuntimeCommandLifecycleSnapshot[]
    }
    const nextTasks = [...tasks].filter((task) => !removedTaskIdsRef.current.has(task.taskId) || task.status === 'running' || task.status === 'backgrounded') as RuntimeCommandLifecycleSnapshot[]
    setRuntimeCommandLifecycle((current) => (
      areRuntimeCommandLifecycleSnapshotsEqual(current, nextTasks) ? current : nextTasks
    ))
    return nextTasks
  }, [currentSessionId, workspacePath])

  const replaceRuntimeTaskCenterOutputEntry = useCallback((
    taskKey: string,
    entry: RuntimeTaskCenterOutputEntry,
  ) => {
    runtimeTaskCenterOutputEntriesRef.current.set(taskKey, entry)
    const next = Object.fromEntries(runtimeTaskCenterOutputEntriesRef.current.entriesIterator())
    setRuntimeTaskCenterOutputEntries(next)
  }, [])

  const createCurrentRuntimeTaskOutputScope = useCallback((task: RuntimeTaskCenterTask) => {
    const sessionId = currentSessionId?.trim()
    const currentWorkspacePath = workspacePath?.trim()
    if (!sessionId || !currentWorkspacePath) {
      return null
    }
    try {
      return createRuntimeTaskCenterOutputScope({
        sessionId,
        workspacePath: currentWorkspacePath,
        taskKey: task.key,
        generation: runtimeTaskCenterOutputGenerationRef.current,
      })
    } catch {
      return null
    }
  }, [currentSessionId, workspacePath])

  const loadRuntimeTaskCenterOutput = useCallback(async (task: RuntimeTaskCenterTask) => {
    const scope = createCurrentRuntimeTaskOutputScope(task)
    if (!scope) {
      return
    }

    if (task.source === 'legacy_runtime_command') {
      const snapshot = runtimeCommandTasks.find((candidate) => candidate.taskId === task.taskId)
      const entry = initializeLegacyRuntimeTaskCenterOutput(scope, {
        content: snapshot?.outputTail,
        truncated: Boolean(
          snapshot?.localEvidenceTruncated
          || snapshot?.outputTruncated
          || snapshot?.previewTruncated
          || snapshot?.stdoutPreviewTruncated
          || snapshot?.stderrPreviewTruncated
          || snapshot?.outputTailPreviewTruncated
        ),
      })
      replaceRuntimeTaskCenterOutputEntry(task.key, entry)
      return
    }

    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    const sessionId = currentSessionId?.trim()
    const currentWorkspacePath = workspacePath?.trim()
    if (!sessionId || !currentWorkspacePath || !wb?.readProviderNeutralCommandTaskOutput) {
      return
    }
    const existing = runtimeTaskCenterOutputEntriesRef.current.get(task.key)
    const initial = existing
      && existing.scope.key === scope.key
      && existing.scope.generation === scope.generation
      ? existing
      : initializeProviderRuntimeTaskCenterOutput(scope)
    const started = beginProviderRuntimeTaskCenterOutputRequest(initial)
    if (started.status !== 'started') {
      return
    }
    const silentBackgroundPoll = initial.state.settled && !initial.state.error
    if (silentBackgroundPoll) {
      runtimeTaskCenterOutputEntriesRef.current.set(task.key, started.entry)
    } else {
      replaceRuntimeTaskCenterOutputEntry(task.key, started.entry)
    }

    try {
      const result = await wb.readProviderNeutralCommandTaskOutput({
        sessionId,
        workspacePath: currentWorkspacePath,
        taskId: task.taskId,
        afterOffset: started.request.requestedOffset,
      })
      const current = runtimeTaskCenterOutputEntriesRef.current.get(task.key)
      if (!current) {
        return
      }
      const transition = result.ok
        ? applyProviderRuntimeTaskCenterOutputResponse(current, started.request, {
            content: result.content,
            nextOffset: result.nextOffset,
            hasMore: result.hasMore,
            truncated: result.localEvidenceTruncated,
          })
        : failProviderRuntimeTaskCenterOutputRequest(current, started.request)
      if (transition.status !== 'stale') {
        const unchangedVisibleOutput = transition.status === 'applied'
          && silentBackgroundPoll
          && transition.entry.state.content === initial.state.content
          && transition.entry.state.nextOffset === initial.state.nextOffset
          && transition.entry.state.hasMore === initial.state.hasMore
          && transition.entry.state.truncated === initial.state.truncated
          && transition.entry.state.error === initial.state.error
        if (unchangedVisibleOutput) {
          runtimeTaskCenterOutputEntriesRef.current.set(task.key, transition.entry)
        } else {
          replaceRuntimeTaskCenterOutputEntry(task.key, transition.entry)
        }
      }
    } catch {
      const current = runtimeTaskCenterOutputEntriesRef.current.get(task.key)
      if (!current) {
        return
      }
      const transition = failProviderRuntimeTaskCenterOutputRequest(current, started.request)
      if (transition.status !== 'stale') {
        replaceRuntimeTaskCenterOutputEntry(task.key, transition.entry)
      }
    }
  }, [
    createCurrentRuntimeTaskOutputScope,
    currentSessionId,
    workspacePath,
    replaceRuntimeTaskCenterOutputEntry,
    runtimeCommandTasks,
  ])

  const handleRuntimeTaskCenterToggleTask = useCallback((task: RuntimeTaskCenterTask) => {
    const current = runtimeTaskCenterOutputEntriesRef.current.get(task.key)
    if (!current || current.state.error) {
      void loadRuntimeTaskCenterOutput(task)
    }
  }, [loadRuntimeTaskCenterOutput])

  const visibleRuntimeCommandTasks = useMemo(
    () => runtimeCommandTasks
      .filter(shouldShowRuntimeCommandTaskInChat)
      .sort((left, right) => {
        const leftActive = canMoveRuntimeCommandToBackground(left) ? 0 : 1
        const rightActive = canMoveRuntimeCommandToBackground(right) ? 0 : 1
        return leftActive - rightActive || right.startedAt.localeCompare(left.startedAt)
      })
      .slice(0, 3),
    [runtimeCommandTasks],
  )
  const controllableForegroundCommandTask = visibleRuntimeCommandTasks.find(canMoveRuntimeCommandToBackground)
  const controllableProviderNeutralCommandTask = runtimeTaskCenterTasks.find((task) => (
    task.source === 'provider_neutral_command' && task.canMoveToBackground
  ))
  const visibleRuntimeTaskNotifications = useMemo(
    () => runtimeTaskNotifications
      .filter((item) => (
        !dismissedRuntimeTaskNotificationIdsRef.current.has(item.id)
        && shouldShowRuntimeTaskNotificationInChat(item, currentSessionId)
      ))
      .sort(sortRuntimeTaskNotifications)
      .slice(0, 4),
    [currentSessionId, runtimeTaskNotifications],
  )

  const mergeRuntimeCommandTask = useCallback((task: RuntimeCommandTaskSnapshot) => {
    setRuntimeCommandTasks((current) => {
      const next = [
        task,
        ...current.filter((item) => item.taskId !== task.taskId),
      ]
      const sorted = next.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      return areRuntimeCommandTaskSnapshotsEqual(current, sorted) ? current : sorted
    })
  }, [])

  const mergeProviderNeutralCommandTask = useCallback((task: RuntimeCommandLifecycleSnapshot) => {
    if (task.status === 'running' || task.status === 'backgrounded') removedTaskIdsRef.current.delete(task.taskId)
    else if (removedTaskIdsRef.current.has(task.taskId)) return
    setRuntimeCommandLifecycle((current) => {
      const next = [
        task,
        ...current.filter((item) => item.taskId !== task.taskId),
      ].sort((left, right) => (
        (right.updatedAt ?? right.createdAt ?? '').localeCompare(left.updatedAt ?? left.createdAt ?? '')
      ))
      return areRuntimeCommandLifecycleSnapshotsEqual(current, next) ? current : next
    })
  }, [])

  const ingestRuntimeTaskNotifications = useCallback((notifications: RuntimeTaskNotification[]) => {
    const scopedNotifications = notifications.filter((item) => runtimeTaskNotificationMatchesChatScope(
      item,
      currentSessionId,
      workspacePath,
    ))
    if (scopedNotifications.length === 0) {
      return
    }

    const visibleNotifications = scopedNotifications
      .filter((item) => (
        shouldShowRuntimeTaskNotificationInChat(item, currentSessionId)
        && !dismissedRuntimeTaskNotificationIdsRef.current.has(item.id)
      ))
    if (visibleNotifications.length > 0) {
      setRuntimeTaskNotifications((current) => {
        const byId = new Map(current.map((item) => [item.id, item]))
        for (const item of visibleNotifications) {
          byId.set(item.id, item)
        }
        const next = [...byId.values()].sort(sortRuntimeTaskNotifications).slice(0, 8)
        return areRuntimeTaskNotificationSnapshotsEqual(current, next) ? current : next
      })
    }
  }, [currentSessionId, workspacePath])

  const backgroundRuntimeCommandTask = useCallback(async (task: RuntimeCommandTaskSnapshot) => {
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (!wb?.backgroundRuntimeCommandTask) {
      addToast({ type: 'warning', message: 'Runtime command background API 不可用。' })
      return
    }

    setRuntimeCommandTaskActionId(task.taskId)
    try {
      const result = await wb.backgroundRuntimeCommandTask({
        taskId: task.taskId,
        sessionId: currentSessionId ?? undefined,
        workspacePath: workspacePath ?? undefined,
        reason: 'Command moved to background from Chat foreground wait panel.',
      })
      if (result.task) {
        mergeRuntimeCommandTask(result.task as RuntimeCommandTaskSnapshot)
      }
      if (!result.ok) addToast({ type: 'warning', message: result.message })
    } catch (error) {
      addToast({
        type: 'error',
        message: error instanceof Error ? error.message : 'Runtime command background failed.',
      })
    } finally {
      setRuntimeCommandTaskActionId(null)
    }
  }, [addToast, currentSessionId, workspacePath, mergeRuntimeCommandTask])

  const abortRuntimeCommandTask = useCallback(async (task: RuntimeCommandTaskSnapshot) => {
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (!wb?.abortRuntimeCommandTask) {
      addToast({ type: 'warning', message: t('chatView.runtimeTaskActiveCard.cancelUnavailable') })
      return
    }
    const key = `legacy_runtime_command:${task.taskId}`
    const pending = stoppingTasks.current
    if (pending.has(key)) return
    const confirmed = await confirmStop(key, {
      title: t('chatView.runtimeTaskCenter.stop'),
      body: `${t('chatView.runtimeTaskActiveCard.cancelConfirm', { label: task.taskId })}\n\n${redactSensitiveReadbackText(task.command).text}`,
      label: t('chatView.runtimeTaskActiveCard.stop'),
      tone: 'danger',
    }, latest => latest.visible && latest.currentSessionId === currentSessionId && latest.workspacePath === workspacePath
      && latest.runtimeCommandTaskActionId !== task.taskId
      && latest.runtimeCommandTasks.some(candidate => candidate.taskId === task.taskId
        && candidate.startedAt === task.startedAt && candidate.command === task.command
        && candidate.sessionId === task.sessionId && candidate.workspacePath === task.workspacePath
        && runtimeCommandTaskMatchesChatScope(candidate, currentSessionId, workspacePath)
        && !isTerminalRuntimeCommandStatus(candidate.status)))
    if (!confirmed || pending !== stoppingTasks.current) return

    pending.add(key)
    setRuntimeCommandTaskActionId(task.taskId)
    try {
      const result = await wb.abortRuntimeCommandTask({
        taskId: task.taskId,
        reason: 'Command aborted from Chat foreground wait panel.',
      })
      if (pending !== stoppingTasks.current) return
      if (result.task) {
        mergeRuntimeCommandTask(result.task as RuntimeCommandTaskSnapshot)
      }
      if (!result.ok) addToast({ type: 'warning', message: result.message })
    } catch (error) {
      if (pending !== stoppingTasks.current) return
      addToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('chatView.runtimeTaskActiveCard.cancelFailed'),
      })
    } finally {
      pending.delete(key)
      if (pending === stoppingTasks.current) setRuntimeCommandTaskActionId(id => id === task.taskId ? null : id)
    }
  }, [addToast, confirmStop, currentSessionId, workspacePath, mergeRuntimeCommandTask, t])

  const runtimeCommandWaitControls = useMemo<RuntimeCommandWaitControls | undefined>(() => (
    visibleRuntimeCommandTasks.length > 0
      ? {
          tasks: visibleRuntimeCommandTasks,
          actionTaskId: runtimeCommandTaskActionId,
          onBackground: backgroundRuntimeCommandTask,
          onAbort: abortRuntimeCommandTask,
        }
      : undefined
  ), [
    abortRuntimeCommandTask,
    backgroundRuntimeCommandTask,
    runtimeCommandTaskActionId,
    visibleRuntimeCommandTasks,
  ])

  const backgroundProviderNeutralTask = useCallback(async (task: RuntimeTaskCenterTask) => {
    const currentWorkspacePath = workspacePath?.trim()
    const sessionId = currentSessionId?.trim()
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (
      task.source !== 'provider_neutral_command'
      || !sessionId
      || !currentWorkspacePath
      || !wb?.backgroundProviderNeutralCommandTask
    ) {
      addToast({
        type: 'warning',
        message: t('chatView.runtimeTaskActiveCard.backgroundUnavailable'),
      })
      return
    }

    setProviderNeutralTaskActionKey(task.key)
    try {
      const result = await wb.backgroundProviderNeutralCommandTask({
        sessionId,
        workspacePath: currentWorkspacePath,
        taskId: task.taskId,
      })
      const latestState = useWorkbenchStore.getState()
      if (
        latestState.currentSessionId !== sessionId
        || normalizeRuntimeScopePath(latestState.currentWorkspace?.path)
          !== normalizeRuntimeScopePath(currentWorkspacePath)
      ) {
        return
      }
      await refreshProviderNeutralCommandTasks()
      if (!result.ok) addToast({ type: 'warning', message: t('chatView.runtimeTaskActiveCard.backgroundFailed') })
    } catch (error) {
      await refreshProviderNeutralCommandTasks().catch(() => undefined)
      addToast({
        type: 'error',
        message: error instanceof Error
          ? error.message
          : t('chatView.runtimeTaskActiveCard.backgroundFailed'),
      })
    } finally {
      setProviderNeutralTaskActionKey(null)
    }
  }, [addToast, currentSessionId, workspacePath, refreshProviderNeutralCommandTasks, t])

  const cancelProviderNeutralTask = useCallback(async (task: RuntimeTaskCenterTask) => {
    const currentWorkspacePath = workspacePath
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (
      task.source !== 'provider_neutral_command'
      || !currentSessionId
      || !currentWorkspacePath
      || !wb?.cancelProviderNeutralCommandTask
    ) {
      addToast({
        type: 'warning',
        message: t('chatView.runtimeTaskActiveCard.cancelUnavailable'),
      })
      return
    }
    const pending = stoppingTasks.current
    if (pending.has(task.key)) return
    const confirmed = await confirmStop(task.key, {
      title: t('chatView.runtimeTaskCenter.stop'),
      body: `${t('chatView.runtimeTaskActiveCard.cancelConfirm', { label: redactSensitiveReadbackText(task.displayLabel).text })}\n${task.taskId}`,
      label: t('chatView.runtimeTaskActiveCard.stop'),
      tone: 'danger',
    }, latest => latest.visible && latest.currentSessionId === currentSessionId && latest.workspacePath === currentWorkspacePath
      && latest.providerNeutralTaskActionKey !== task.key
      && latest.runtimeTaskCenterTasks.some(candidate => candidate.key === task.key && candidate.source === task.source
        && candidate.taskId === task.taskId && candidate.createdAt === task.createdAt
        && candidate.displayLabel === task.displayLabel && candidate.canCancel))
    if (!confirmed || pending !== stoppingTasks.current) return

    pending.add(task.key)
    setProviderNeutralTaskActionKey(task.key)
    try {
      const result = await wb.cancelProviderNeutralCommandTask({
        sessionId: currentSessionId,
        workspacePath: currentWorkspacePath,
        taskId: task.taskId,
      })
      const latestState = useWorkbenchStore.getState()
      if (
        pending !== stoppingTasks.current
        || latestState.currentSessionId !== currentSessionId
        || normalizeRuntimeScopePath(latestState.currentWorkspace?.path) !== normalizeRuntimeScopePath(currentWorkspacePath)
      ) {
        return
      }
      if (result.ok) {
        await refreshProviderNeutralCommandTasks()
      }
      if (!result.ok) addToast({ type: 'warning', message: t('chatView.runtimeTaskActiveCard.cancelFailed') })
    } catch (error) {
      if (pending !== stoppingTasks.current) return
      addToast({
        type: 'error',
        message: error instanceof Error
          ? error.message
          : t('chatView.runtimeTaskActiveCard.cancelFailed'),
      })
    } finally {
      pending.delete(task.key)
      if (pending === stoppingTasks.current) setProviderNeutralTaskActionKey(key => key === task.key ? null : key)
    }
  }, [addToast, confirmStop, currentSessionId, workspacePath, refreshProviderNeutralCommandTasks, t])

  const removeProviderNeutralTaskHistory = useCallback(async (tasks: readonly RuntimeTaskCenterTask[]) => {
    const sessionId = currentSessionId?.trim(), currentWorkspacePath = workspacePath?.trim()
    const wb = typeof window === 'undefined' ? undefined : window.workbench
    if (!sessionId || !currentWorkspacePath || !wb?.removeProviderNeutralCommandTaskHistory) throw new Error(t('prototype.workbenchData.taskHistoryRemoveFailed'))
    const selected = tasks.filter((task) => task.source === 'provider_neutral_command' && task.canRemoveHistory)
    if (!selected.length) return
    const scope = runtimeTaskHistoryClearRequestRef.current
    historyRemovalsPendingRef.current += 1
    setProviderNeutralTaskHistoryClearBusy(true)
    try {
      const result = await wb.removeProviderNeutralCommandTaskHistory({ sessionId, workspacePath: currentWorkspacePath, taskIds: selected.map((task) => task.taskId) })
      if (runtimeTaskHistoryClearRequestRef.current !== scope) return
      if (!result.ok) throw new Error(t('prototype.workbenchData.taskHistoryRemoveFailed'))
      const removed = new Set(result.removedTaskIds)
      taskListGenerationRef.current += 1
      for (const id of removed) removedTaskIdsRef.current.add(id)
      const keys = selected.filter((task) => removed.has(task.taskId)).map((task) => task.key)
      for (const key of keys) runtimeTaskCenterOutputEntriesRef.current.delete(key)
      setRuntimeTaskCenterOutputEntries((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key))))
      setRuntimeCommandLifecycle((current) => current.filter((task) => !removed.has(task.taskId)))
      await refreshProviderNeutralCommandTasks()
      if (result.skippedTaskIds.length) throw new Error(t('prototype.workbenchData.taskHistoryRemovePartial'))
    } finally {
      if (runtimeTaskHistoryClearRequestRef.current === scope) {
        historyRemovalsPendingRef.current -= 1
        setProviderNeutralTaskHistoryClearBusy(historyRemovalsPendingRef.current > 0)
      }
    }
  }, [currentSessionId, workspacePath, refreshProviderNeutralCommandTasks, t])

  const clearProviderNeutralTaskHistory = useCallback(async () => {
    const currentWorkspacePath = workspacePath?.trim()
    const sessionId = currentSessionId?.trim()
    const wb = typeof window !== 'undefined' ? window.workbench : undefined
    if (!sessionId || !currentWorkspacePath || !wb?.clearProviderNeutralCommandTaskHistory) {
      addToast({
        type: 'warning',
        message: t('chatView.runtimeTaskCenter.clearFailed'),
      })
      return
    }

    const requestId = runtimeTaskHistoryClearRequestRef.current + 1
    runtimeTaskHistoryClearRequestRef.current = requestId
    setProviderNeutralTaskHistoryClearBusy(true)
    try {
      const result = await wb.clearProviderNeutralCommandTaskHistory({
        sessionId,
        workspacePath: currentWorkspacePath,
      })
      const latestState = useWorkbenchStore.getState()
      if (
        runtimeTaskHistoryClearRequestRef.current !== requestId
        || latestState.currentSessionId !== sessionId
        || normalizeRuntimeScopePath(latestState.currentWorkspace?.path)
          !== normalizeRuntimeScopePath(currentWorkspacePath)
      ) {
        return
      }
      if (!result.ok) {
        addToast({
          type: 'warning',
          message: t('chatView.runtimeTaskCenter.clearFailed'),
        })
        return
      }

      runtimeTaskCenterOutputGenerationRef.current += 1
      runtimeTaskCenterOutputEntriesRef.current.clear()
      setRuntimeTaskCenterOutputEntries({})
      await refreshProviderNeutralCommandTasks()
      const partial = result.failedCount > 0 || result.skippedCount > 0
      if (partial) addToast({ type: 'warning', message: t('chatView.runtimeTaskCenter.clearPartial') })
    } catch {
      if (runtimeTaskHistoryClearRequestRef.current === requestId) {
        addToast({
          type: 'error',
          message: t('chatView.runtimeTaskCenter.clearFailed'),
        })
      }
    } finally {
      if (runtimeTaskHistoryClearRequestRef.current === requestId) {
        setProviderNeutralTaskHistoryClearBusy(false)
      }
    }
  }, [addToast, currentSessionId, workspacePath, refreshProviderNeutralCommandTasks, t])

  const dismissRuntimeTaskNotification = useCallback((item: RuntimeTaskNotification) => {
    dismissedRuntimeTaskNotificationIdsRef.current.set(item.id, true)
    setRuntimeTaskNotifications((current) => current.filter((candidate) => candidate.id !== item.id))
  }, [])

  const handleRuntimeTaskNotification = useCallback(async (item: RuntimeTaskNotification): Promise<boolean> => {
    if (!currentSessionId) {
      addToast({ type: 'warning', message: '当前没有可处理的会话。' })
      return false
    }
    if (connectionStatus !== 'connected') {
      addToast({ type: 'warning', message: '后端未连接，暂时不能让智能体处理。' })
      return false
    }
    if (isGenerating) {
      addToast({ type: 'warning', message: '智能体正在回复，稍后再处理这条后台任务通知。' })
      return false
    }

    const content = buildRuntimeTaskHandlingPrompt(item)
    const now = Date.now()
    const conversationContext = getConversationContextBeforeSend({
      content,
      rawModelContent: content,
      sessionId: currentSessionId,
      now,
    })
    const messageId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
    setRuntimeTaskNotificationHandlingId(item.id)
    try {
      await sendChatMessage(currentSessionId, content, {
        userTurn: {
          version: CHAT_USER_TURN_DRAFT_VERSION,
          messageId,
          displayContent: content,
        },
        backendType: selectedBackendType,
        speedTier: readChatModelSpeedTier(currentModel),
        apiProvider: currentModel?.providerId,
        model: currentModel?.modelId ?? selectedModel,
        modelLabel: currentModel?.name ?? selectedModel,
        providerLabel: currentModel?.channelName ?? currentModel?.provider,
        thinkingTier,
        conversationContext,
      })
      dismissedRuntimeTaskNotificationIdsRef.current.set(item.id, true)
      setRuntimeTaskNotifications((current) => current.filter((candidate) => candidate.id !== item.id))
      return true
    } catch (error) {
      addToast({
        type: 'error',
        message: error instanceof Error ? error.message : '处理后台任务通知失败。',
      })
      return false
    } finally {
      setRuntimeTaskNotificationHandlingId(null)
    }
  }, [
    addToast,
    connectionStatus,
    currentModel,
    currentSessionId,
    getConversationContextBeforeSend,
    isGenerating,
    selectedBackendType,
    selectedModel,
    thinkingTier,
  ])

  useEffect(() => {
    dismissedRuntimeTaskNotificationIdsRef.current.clear()
    setRuntimeTaskNotifications([])
    setRuntimeTaskNotificationHandlingId(null)
    setRuntimeCommandTasks(current => current.length ? [] : current)
    setRuntimeCommandLifecycle(current => current.length ? [] : current)
    setRuntimeCommandTaskActionId(null)
    setProviderNeutralTaskActionKey(null)
    runtimeTaskHistoryClearRequestRef.current += 1
    taskListGenerationRef.current += 1
    removedTaskIdsRef.current.clear()
    historyRemovalsPendingRef.current = 0
    setProviderNeutralTaskHistoryClearBusy(false)
    runtimeTaskCenterOutputGenerationRef.current += 1
    runtimeTaskCenterOutputEntriesRef.current.clear()
    setRuntimeTaskCenterOutputEntries({})
    return () => { stoppingTasks.current = new Set() }
  }, [currentSessionId, workspacePath])

  useEffect(() => () => {
    dismissedRuntimeTaskNotificationIdsRef.current.clear()
    runtimeTaskHistoryClearRequestRef.current += 1
    taskListGenerationRef.current += 1
    runtimeTaskCenterOutputGenerationRef.current += 1
    runtimeTaskCenterOutputEntriesRef.current.clear()
  }, [])

  useEffect(() => {
    if (!visible) {
      return undefined
    }

    const handleRuntimeTaskNotification = (event: Event) => {
      const notification = getRuntimeTaskNotificationBridgeDetail(event)
      if (!notification) {
        return
      }
      ingestRuntimeTaskNotifications([notification])
    }

    window.addEventListener(RUNTIME_TASK_NOTIFICATION_BRIDGE_EVENT, handleRuntimeTaskNotification)
    return () => window.removeEventListener(RUNTIME_TASK_NOTIFICATION_BRIDGE_EVENT, handleRuntimeTaskNotification)
  }, [visible, ingestRuntimeTaskNotifications])

  useEffect(() => {
    if (!visible) {
      return undefined
    }

    const handleRuntimeCommandTask = (event: Event) => {
      const task = getRuntimeCommandTaskBridgeDetail(event)
      if (!task || !runtimeCommandTaskMatchesChatScope(task as RuntimeCommandTaskSnapshot, currentSessionId, workspacePath)) {
        return
      }
      mergeRuntimeCommandTask(task as RuntimeCommandTaskSnapshot)
    }

    window.addEventListener(RUNTIME_COMMAND_TASK_BRIDGE_EVENT, handleRuntimeCommandTask)
    return () => window.removeEventListener(RUNTIME_COMMAND_TASK_BRIDGE_EVENT, handleRuntimeCommandTask)
  }, [visible, currentSessionId, workspacePath, mergeRuntimeCommandTask])

  useEffect(() => {
    if (!visible) {
      return undefined
    }

    const handleProviderNeutralCommandTask = (event: Event) => {
      const update = getProviderNeutralCommandTaskBridgeDetail(event)
      if (
        !update
        || update.sessionId !== currentSessionId
        || normalizeRuntimeScopePath(update.workspacePath)
          !== normalizeRuntimeScopePath(workspacePath)
      ) {
        return
      }
      mergeProviderNeutralCommandTask(update.task as RuntimeCommandLifecycleSnapshot)
    }

    window.addEventListener(
      PROVIDER_NEUTRAL_COMMAND_TASK_BRIDGE_EVENT,
      handleProviderNeutralCommandTask,
    )
    return () => window.removeEventListener(
      PROVIDER_NEUTRAL_COMMAND_TASK_BRIDGE_EVENT,
      handleProviderNeutralCommandTask,
    )
  }, [visible, currentSessionId, workspacePath, mergeProviderNeutralCommandTask])

  useEffect(() => {
    if (!visible || !currentSessionId || !window.workbench?.listRuntimeTaskNotifications) {
      return undefined
    }
    let disposed = false
    let timeoutId: number | undefined

    const scheduleNextPoll = (delayMs: number) => {
      timeoutId = window.setTimeout(() => {
        void pollRuntimeTaskNotifications()
      }, delayMs)
    }

    const pollRuntimeTaskNotifications = async () => {
      let nextDelay = isGenerating ? RUNTIME_TASK_NOTIFICATION_POLL_MS : RUNTIME_TASK_NOTIFICATION_IDLE_POLL_MS
      if (!isGenerating && isDocumentHidden()) {
        if (!disposed) {
          scheduleNextPoll(nextDelay)
        }
        return
      }
      try {
        const notifications = await window.workbench.listRuntimeTaskNotifications({
          sessionId: currentSessionId,
          workspacePath,
          limit: 20,
        })
        if (disposed) return

        const visibleNotifications = (notifications as RuntimeTaskNotification[])
          .filter((item) => (
            shouldShowRuntimeTaskNotificationInChat(item, currentSessionId)
            && !dismissedRuntimeTaskNotificationIdsRef.current.has(item.id)
          ))
        if (visibleNotifications.length > 0) {
          nextDelay = RUNTIME_TASK_NOTIFICATION_POLL_MS
        }
        ingestRuntimeTaskNotifications(notifications as RuntimeTaskNotification[])
      } catch {
        // Toast polling is advisory only; chat-turn injection remains the source of truth.
      }
      if (!disposed) {
        scheduleNextPoll(nextDelay)
      }
    }

    const cancelInitialPoll = scheduleAfterFirstVisiblePaint(() => {
      void pollRuntimeTaskNotifications()
    })

    return () => {
      disposed = true
      cancelInitialPoll()
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId)
      }
    }
  }, [visible, currentSessionId, workspacePath, ingestRuntimeTaskNotifications, isGenerating])

  useEffect(() => {
    if (!visible || !currentSessionId || !window.workbench?.listRuntimeCommandTasks) {
      setRuntimeCommandTasks((current) => current.length === 0 ? current : [])
      return undefined
    }

    let disposed = false
    let timeoutId: number | undefined

    const scheduleNextPoll = (delayMs: number) => {
      timeoutId = window.setTimeout(() => {
        void pollRuntimeCommandTasks()
      }, delayMs)
    }

    const pollRuntimeCommandTasks = async () => {
      let nextDelay = isGenerating ? RUNTIME_COMMAND_TASK_POLL_MS : RUNTIME_COMMAND_TASK_IDLE_POLL_MS
      if (!isGenerating && isDocumentHidden()) {
        if (!disposed) {
          scheduleNextPoll(nextDelay)
        }
        return
      }
      try {
        const tasks = await window.workbench.listRuntimeCommandTasks({
          sessionId: currentSessionId,
          workspacePath,
          limit: 10,
        })
        if (disposed) return
        const nextTasks = [...(tasks as RuntimeCommandTaskSnapshot[])]
        if (nextTasks.some(shouldShowRuntimeCommandTaskInChat) || nextTasks.some(canMoveRuntimeCommandToBackground)) {
          nextDelay = RUNTIME_COMMAND_TASK_POLL_MS
        }
        setRuntimeCommandTasks((current) => (
          areRuntimeCommandTaskSnapshotsEqual(current, nextTasks) ? current : nextTasks
        ))
      } catch {
        if (!disposed) {
          setRuntimeCommandTasks((current) => current.length === 0 ? current : [])
        }
      }
      if (!disposed) {
        scheduleNextPoll(nextDelay)
      }
    }

    const cancelInitialPoll = scheduleAfterFirstVisiblePaint(() => {
      void pollRuntimeCommandTasks()
    })

    return () => {
      disposed = true
      cancelInitialPoll()
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId)
      }
    }
  }, [visible, currentSessionId, workspacePath, isGenerating])

  useEffect(() => {
    const currentWorkspacePath = workspacePath?.trim()
    if (
      !visible
      || !currentSessionId
      || !currentWorkspacePath
      || !window.workbench?.listProviderNeutralCommandTasks
    ) {
      setRuntimeCommandLifecycle((current) => current.length === 0 ? current : [])
      return undefined
    }

    let disposed = false
    let timeoutId: number | undefined

    const scheduleNextPoll = (delayMs: number) => {
      timeoutId = window.setTimeout(() => {
        void pollProviderNeutralCommandTasks()
      }, delayMs)
    }

    const pollProviderNeutralCommandTasks = async () => {
      let nextDelay = isGenerating ? RUNTIME_COMMAND_TASK_POLL_MS : RUNTIME_COMMAND_TASK_IDLE_POLL_MS
      if (!isGenerating && isDocumentHidden()) {
        if (!disposed) scheduleNextPoll(nextDelay)
        return
      }
      try {
        const tasks = await refreshProviderNeutralCommandTasks()
        if (disposed) return
        if (tasks.some((task) => task.status === 'running' || task.status === 'backgrounded')) {
          nextDelay = RUNTIME_COMMAND_TASK_POLL_MS
        }
      } catch {
        if (!disposed) {
          setRuntimeCommandLifecycle((current) => current.length === 0 ? current : [])
        }
      }
      if (!disposed) scheduleNextPoll(nextDelay)
    }

    const cancelInitialPoll = scheduleAfterFirstVisiblePaint(() => {
      void pollProviderNeutralCommandTasks()
    })

    return () => {
      disposed = true
      cancelInitialPoll()
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }
  }, [
    visible,
    currentSessionId,
    workspacePath,
    isGenerating,
    refreshProviderNeutralCommandTasks,
  ])

  useEffect(() => activateVisibilityOwnedResource(
    visible && Boolean(controllableProviderNeutralCommandTask || controllableForegroundCommandTask),
    () => {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.key.toLowerCase() !== 'b') {
          return
        }
        event.preventDefault()
        if (controllableProviderNeutralCommandTask) {
          void backgroundProviderNeutralTask(controllableProviderNeutralCommandTask)
        } else if (controllableForegroundCommandTask) {
          void backgroundRuntimeCommandTask(controllableForegroundCommandTask)
        }
      }

      window.addEventListener('keydown', handleKeyDown)
      return () => window.removeEventListener('keydown', handleKeyDown)
  }), [
    backgroundProviderNeutralTask,
    backgroundRuntimeCommandTask,
    visible,
    controllableForegroundCommandTask,
    controllableProviderNeutralCommandTask,
  ])

  return {
    activeRuntimeTaskCount,
    backgroundProviderNeutralTask,
    cancelProviderNeutralTask,
    clearProviderNeutralTaskHistory,
    removeProviderNeutralTaskHistory,
    dismissRuntimeTaskNotification,
    handleRuntimeTaskCenterToggleTask,
    handleRuntimeTaskNotification,
    loadRuntimeTaskCenterOutput,
    providerNeutralTaskActionKey,
    providerNeutralTaskHistoryClearBusy,
    runtimeCommandLifecycleForMessageList,
    runtimeCommandWaitControls,
    runtimeTaskActiveTurnTokens,
    runtimeTaskCenterOpen,
    runtimeTaskCenterOutputStateByTaskKey,
    runtimeTaskCenterPanelTasks,
    runtimeTaskCenterTasks,
    runtimeTaskNotificationHandlingId,
    setRuntimeTaskCenterOpen,
    visibleRuntimeTaskNotifications,
  }
}

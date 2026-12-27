// SPDX-License-Identifier: MPL-2.0
import { runningGenerationTitle } from '@/features/chat/message-list/toolCallPresentation'
import { useConversationRunPhase } from '@/features/chat/activity/useConversationRunPhase'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { readProviderIncompletePresentation } from '@shared/providers/providerActivityPresentation'
import { ProductActivityLogo } from '@/components/brand/ProductActivityLogo'
import { resolveProductLogoThemeVariant } from '@/components/brand/productLogoThemeVariant'
import { useI18n } from '@/i18n/I18nProvider'
import { useTheme } from '@/theme/ThemeProvider'
import { countTurnOutputTokens } from '@/features/chat/activity/turnOutputTokens'
import type { RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import './PrototypeRunStatus.css'
import { useAgentTasks, openAgentTaskIndex } from '@/features/agent/useAgentTasks'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import { useStageWorkflows } from '@/features/agent/useStageWorkflows'
import { usePendingRetry } from '@/features/chat/turn-control/pendingRetryProjection'
import { RetryReason } from './RetryReason'

export interface RunStatusTasks {
  sessionId: string | null
  tasks: readonly RuntimeTaskCenterTask[]
  onOpen: () => void
}

function durationLabel(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
    : `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

/** The live conversation keeps its mark at the tail, including between turns. */
export function PrototypeRunStatus({ sessionId, messages, running, compacting = false, taskActivity }: { sessionId: string | null; messages: readonly ChatMessage[]; running: boolean; compacting?: boolean; taskActivity?: RunStatusTasks }) {
  const { t } = useI18n()
  const theme = useTheme()
  const agents = useAgentTasks(sessionId)
  const workflows = useStageWorkflows(sessionId)
  const workflowTaskIds = new Set(workflows.workflows.flatMap(workflow => workflow.nodes.flatMap(node => node.attempts.map(attempt => attempt.taskId))))
  const tasks = taskActivity?.sessionId === sessionId ? taskActivity.tasks : undefined
  const pendingAgents = agents.tasks.filter(task => !workflowTaskIds.has(task.id) && task.executions.some(execution => isAgentExecutionActive(execution.status)))
  const waitingTasks = pendingAgents.filter(task => task.queuePaused || task.executions.some(execution => execution.status === 'waiting'
    && (execution.waitReason === 'approval' || execution.waitReason === 'question'))).length
  const runningWorkflows = workflows.workflows.filter(workflow => workflow.status === 'running'
    || workflow.nodes.some(node => node.status === 'running' || node.status === 'waiting')).length
  const waitingWorkflows = workflows.workflows.filter(workflow => workflow.status === 'paused'
    && !workflow.nodes.some(node => node.status === 'running' || node.status === 'waiting')).length
  const activeTasks = (tasks?.filter((task) => task.section === 'active').length ?? 0) + pendingAgents.length - waitingTasks
    + runningWorkflows
  const pendingRetry = usePendingRetry(sessionId)
  const retrying = Boolean(pendingRetry)
  const output = useMemo(() => countTurnOutputTokens(messages), [messages])
  const autoRetryStartRef = useRef<{ targetId: string; startedAt: number } | null>(null)
  const turn = useMemo(() => {
    let latest: ChatMessage | undefined, startedAt: number | undefined, hasPriorIncompleteOrError = false
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message.role === 'user') { startedAt = message.timestamp; break }
      if (message.role !== 'assistant') continue
      if (!latest) {
        latest = message
      } else if (message.meta?.turnError || readProviderIncompletePresentation(message)) {
        hasPriorIncompleteOrError = true
      }
    }
    const latestIsSettledFailure = Boolean(
      latest && latest.isComplete !== false && (latest.meta?.turnError || readProviderIncompletePresentation(latest)),
    )
    const retryMatched = Boolean(
      pendingRetry && (!latest || latest.id === pendingRetry.targetMessageId || hasPriorIncompleteOrError || Boolean(latest.meta?.retryOf)),
    )
    const retryStartedAt = retryMatched
      ? pendingRetry!.startedAt
      : latest && latest.isComplete === false && (hasPriorIncompleteOrError || Boolean(latest.meta?.retryOf))
        ? latest.timestamp
        : undefined
    return {
      latest,
      latestIsSettledFailure,
      retryStartedAt,
      startedAt: retryStartedAt ?? (latestIsSettledFailure ? undefined : startedAt ?? (latest?.isComplete === false ? latest.timestamp : undefined)),
    }
  }, [messages, pendingRetry])
  const [now, setNow] = useState(Date.now)
  const phase = useConversationRunPhase({ sessionId, messages, running, compacting, now,
    retryLabel: retrying && turn.latestIsSettledFailure
      ? t(pendingRetry?.phase === 'requesting' ? 'prototype.chat.searchRetryPending' : 'messageList.action.preparing') : undefined })
  // The media activity already names the live step. Keep the usual turn counters.
  const generationInTimeline = turn.latest?.toolCalls?.some(call => (call.name === 'generate_audio' || call.name === 'generate_video' || call.name === 'generate_3d')
    && (call.status === 'running' || call.status === 'pending') && phase.label === runningGenerationTitle(call, t))
  const effectiveCompacting = phase.compacting
  // 轮次本身在进行（含等确认、重试请求中）才计时、报 token 和状态；轮次结束后只剩后台任务时，交给任务按钮表达。
  const turnActive = running || effectiveCompacting || retrying || phase.interrupted
  const busy = turnActive || activeTasks > 0
  if (!turnActive) {
    autoRetryStartRef.current = null
  } else if (turn.latestIsSettledFailure && turn.startedAt === undefined && turn.latest) {
    if (autoRetryStartRef.current?.targetId !== turn.latest.id) {
      autoRetryStartRef.current = { targetId: turn.latest.id, startedAt: Date.now() }
    }
  }
  const recovery = phase.recovery
  const start = compacting ? undefined : (turn.startedAt ?? (turnActive ? autoRetryStartRef.current?.startedAt : undefined))
  useEffect(() => {
    if (!turnActive || start === undefined) return
    let timer: ReturnType<typeof setInterval> | undefined
    const update = () => setNow(Date.now())
    const visibility = () => {
      if (timer) clearInterval(timer)
      if (!document.hidden) { update(); timer = setInterval(update, 1000) }
    }
    visibility()
    document.addEventListener('visibilitychange', visibility)
    return () => { if (timer) clearInterval(timer); document.removeEventListener('visibilitychange', visibility) }
  }, [turnActive, start])

  if (!busy && waitingTasks + waitingWorkflows === 0 && !recovery?.message && !recovery?.code
    && (turn.latestIsSettledFailure || messages.length === 0)) return null
  const duration = turnActive && start !== undefined ? durationLabel(now - start) : null
  const tokenCount = output.tokens >= 1000 ? `${(output.tokens / 1000).toFixed(1)}k` : String(output.tokens)
  const taskLabel = activeTasks > 0
    ? t(activeTasks === 1 ? 'prototype.chat.activityRunningTask' : 'prototype.chat.activityRunningTasks', { count: activeTasks })
    : t('prototype.agentTask.waitingTasks', { count: waitingTasks + waitingWorkflows })
  return <div className="prototype-run-status" data-hbs-run-status={sessionId ?? ''} data-active={busy}>
    <ProductActivityLogo key={sessionId} active={busy && !phase.still} size={20} variant={resolveProductLogoThemeVariant(theme.resolvedThemePreset)} decorative replayLabel={t('prototype.chat.activityLogoReplay')} />
    <div className="prototype-run-details">
      {duration && <span className="prototype-run-duration" aria-label={t('prototype.chat.activityElapsed', { duration })}>{duration}</span>}
      {turnActive && !effectiveCompacting && !turn.latestIsSettledFailure && output.tokens > 0 && <span className="prototype-run-tokens" data-hbs-tooltip={t(output.estimated ? 'prototype.chat.activityTokensEstimated' : 'prototype.chat.activityTokensReported')} aria-label={t(output.estimated ? 'prototype.chat.activityTokensEstimateLabel' : 'prototype.chat.activityTokensLabel', { count: output.tokens })}>{tokenCount} tokens</span>}
      {activeTasks + waitingTasks + waitingWorkflows > 0 && <span><button type="button" className="prototype-run-tasks" onClick={() => {
        if (sessionId) openAgentTaskIndex(sessionId)
        taskActivity?.onOpen()
      }} data-hbs-tooltip={t('prototype.chat.activityOpenTasks')}>{taskLabel}</button></span>}
      {turnActive && !generationInTimeline && <span role="status">{phase.label}</span>}
      <RetryReason recovery={recovery} />
    </div>
  </div>
}

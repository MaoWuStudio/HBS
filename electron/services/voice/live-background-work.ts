// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isAgentExecutionActive, latestAgentExecution, type AgentTask } from '@shared/agents/agentTasks'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import type { ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { readAgentReport } from '../harness/agents/agent-task-reports'
import { currentAgentTaskService } from '../harness/agents/agent-task-service'
import { currentChatGoalController } from '../harness/sessions/chat-goal-controller'
import { getDb } from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from '../persistence/database/hbs-harness-message-codec'
import { HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE, HBS_HARNESS_CORE_TURNS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { readAgentExecutionSource, type SessionInboxEventRecord } from '../persistence/database/session-async-state-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { getActiveMainSessionInputId, getActiveMainSessionRetryAt } from '../session-operations/main-session-operation-admission'
import { LIVE_PROGRESS_BATCH_MS, livePerception, liveRecord } from './live-perception-coordinator'
import type { LiveBackgroundReport, LiveBackgroundUpdate } from './live-task-updates'
import type { LiveVoiceSessionUpdate } from './live-voice-session-service'

type Change = Pick<ChatTurnControlSnapshot, 'sessionId' | 'goal'> | AgentTask | SessionInboxEventRecord
  | { sessionId: string; retryChanged: true; childTaskId?: string | undefined }
type FindingReceipt = { canReadFinding: (closing?: boolean) => boolean; lastObservationAt?: number }
const observers = new Map<string, {
  changed: (change: Change) => void
  finding: (callId: string, at: number) => FindingReceipt | undefined
}>()

/** Last successful observation receipt in this exact turn at the time of
 * reporting. It does not establish which observation supports a given claim.
 * Do not read the tool arguments, output, or any neighbouring turn. */
export function lastLiveObservationAt(sessionId: string, turnId: string, reportedAt: number) {
  try {
    const ref = `$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}.toolResult`
    const rows = getDb().prepare(`
      SELECT m.timestamp AS at, json_extract(m.metadata, '${ref}.toolName') AS name
      FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} o
      JOIN messages m ON m.session_id=o.session_id AND m.id=o.message_id
      WHERE o.session_id=? AND o.turn_id=? AND m.role='tool' AND m.timestamp>0 AND m.timestamp<=?
        AND json_valid(m.metadata) AND json_extract(m.metadata, '${ref}.status')='completed'
        AND NOT COALESCE(json_extract(m.metadata, '${ref}.isError'), 0)
      ORDER BY o.output_ordinal DESC`).iterate(sessionId, turnId, reportedAt)
    for (const row of rows) {
      if (!liveRecord(row) || typeof row.name !== 'string' || typeof row.at !== 'number' || !Number.isSafeInteger(row.at)) continue
      const tool = getCanonicalToolRegistryEntryByWireName(row.name) ?? getCanonicalToolRegistryEntry(row.name)
      if (tool?.observation) return row.at
    }
  } catch { /* Missing timing evidence must not suppress a report. */ }
}

function runningGoalTurn(sessionId: string, goalId: string, at: number) {
  try {
    const turn = getDb().prepare(`SELECT turn_id FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
      WHERE session_id=? AND status='running' AND started_at<=?`).pluck().get(sessionId, at)
    if (typeof turn === 'string' && currentChatGoalController()?.ownsTurn(sessionId, turn, goalId)) {
      return turn
    }
  } catch { /* No live turn to attribute this checkpoint to. */ }
}

function retryTime(sessionId: string) {
  const at = getActiveMainSessionRetryAt(sessionId)
  if (at !== undefined && Number.isFinite(new Date(at).getTime())) return new Date(at).toISOString()
}

/** A queued follow-up does not replace the execution still doing the work. */
function currentExecution(task: AgentTask) {
  const latest = latestAgentExecution(task)
  if (latest?.status !== 'queued') return latest
  for (let i = task.executions.length - 2; i >= 0; i--) {
    const item = task.executions[i]!
    if (item.status !== 'queued') return isAgentExecutionActive(item.status) || task.queuePaused ? item : latest
  }
  return latest
}

/** Reuse Host projections. A voice read never consumes the parent's inbox or wakes a model. */
export function publishLiveWorkChange(change: Change) {
  const sessionId = 'recipientSessionId' in change ? change.recipientSessionId : 'parentSessionId' in change ? change.parentSessionId : change.sessionId
  try { observers.get(sessionId)?.changed(change) } catch { console.warn('[Live] 后台进度同步失败') }
}

/** Only a finding from a turn owned by this Goal can outlive its dispatch. */
export function captureLiveFinding(sessionId: string, callId: string, at: number) {
  return observers.get(sessionId)?.finding(callId, at)
}

export function observeLiveWork(sessionId: string, callId: string, listener: (update: LiveVoiceSessionUpdate) => void,
  allowed: (messageId: string) => boolean, summarize: (text: string) => string) {
  const valid = () => observers.get(sessionId)?.changed === changed && livePerception.hangupState(sessionId, callId) === 'active'
  let timer: ReturnType<typeof setTimeout> | undefined
  let state: LiveBackgroundUpdate | undefined
  let completedFor: string | undefined
  const reports = new Map<string, LiveBackgroundReport>()
  let lastGoal: string | undefined
  let reportingWait = false
  let lastProgress: string | undefined
  let progressAt = 0
  let progressObservation: number | undefined
  let progressRevision = 0
  let progressWorkCount = 0
  const childStates = new Map<string, string>()
  const send = (background: LiveBackgroundUpdate | null) => {
    if (!valid()) return
    listener({ kind: 'progress', status: 'working', callId, summary: '', triggerVoiceResponse: false, background })
  }
  const readContext = (generation: number) => {
    if (!valid() || generation !== getMainSessionRuntimeAuthorityGeneration(sessionId)) return
    const input = getActiveMainSessionInputId(sessionId)
    if (input && !allowed(input)) return
    const goal = currentChatGoalController()?.peekCurrent(sessionId)
    if (goal && (!allowed(goal.sourceMessageId) || goal.waitReason === 'session_changed')) return
    return { input, goal }
  }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (!valid()) return
    // Keep only revocable pointers. A state change must not displace an
    // unread finding from this or another child.
    for (const [key, report] of reports) if (!report.read()) reports.delete(key)
    const batch = [...reports.values()]
    const latest = batch.at(-1)
    const update = state ?? { at: latest?.at ?? Date.now(), taskId: randomUUID(), read: () => undefined }
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const readMain: LiveBackgroundUpdate['readMain'] = () => {
      const context = readContext(generation)
      if (!context) return
      const { input, goal } = context
      if (goal?.status === 'paused' || goal?.waitReason === 'user_stopped') return { kind: 'paused', reason: goal.waitReason }
      const retryAt = input && retryTime(sessionId)
      if (retryAt) return { kind: 'waiting_retry', retryAt }
      if (goal?.status === 'waiting') return { kind: 'waiting', reason: goal.waitReason }
      if (input || goal?.status === 'running') return { kind: 'working' }
    }
    try { send({ ...update, readMain, ...(latest && { reports: batch }) }) }
    catch { console.warn('[Live] 后台简报投递失败') }
  }
  const schedule = () => { timer ??= setTimeout(flush, LIVE_PROGRESS_BATCH_MS) }
  const finding = (owner: string, at: number): FindingReceipt | undefined => {
    if (owner !== callId || !valid()) return
    const goals = currentChatGoalController()
    const goal = goals?.peekCurrent(sessionId)
    if (!goals || !goal) return
    const { id, intentRevision, sourceMessageId } = goal
    const turn = runningGoalTurn(sessionId, id, at)
    if (!turn) return
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const input = getActiveMainSessionInputId(sessionId)
    const canReadFinding = (closing = false) => {
      try {
        if (currentChatGoalController() !== goals) return false
        const context = readContext(generation)
        if (!context) return false
        // The terminal reply can be read after the active projection has
        // retired. Only its own successful Goal can authorize that last read.
        const current = context.goal ?? (closing ? goals.readCurrent(sessionId) : undefined)
        if (!current || current.dismissed || !context.goal && (current.status !== 'achieved' || !allowed(sourceMessageId))) return false
        return current.id === id && current.intentRevision === intentRevision && current.sourceMessageId === sourceMessageId
          && current.status !== 'paused' && current.status !== 'ended' && current.waitReason !== 'user_stopped'
          && (!input || input === sourceMessageId || input === context.input || allowed(input))
      } catch { return false }
    }
    const lastObservationAt = lastLiveObservationAt(sessionId, turn, at)
    return { canReadFinding, ...(lastObservationAt && { lastObservationAt }) }
  }
  const pointer = (at: number, read: LiveBackgroundUpdate['read']): LiveBackgroundUpdate => {
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    return { at, taskId: randomUUID(), read: () => {
      try {
        if (valid() && generation === getMainSessionRuntimeAuthorityGeneration(sessionId)) return read()
      } catch { /* The source is no longer available. */ }
    } }
  }
  const queue = (at: number, read: LiveBackgroundUpdate['read'], childResultFor?: string) => {
    state = pointer(at, read)
    completedFor = childResultFor
    schedule()
  }
  function report(event: SessionInboxEventRecord) {
    const read = () => {
      const service = currentAgentTaskService()
      const item = service && readAgentReport(service, sessionId, event)
      if (!item || !allowed(item.sourceMessageId)) return
      if (item.goalId) {
        const goal = currentChatGoalController()?.peekCurrent(sessionId)
        if (goal?.id !== item.goalId || goal.status === 'paused' || goal.status === 'ended'
          || goal.waitReason === 'user_stopped' || goal.waitReason === 'session_changed') return
      }
      return item
    }
    const item = read()
    if (!item) return
    const key = item.priority === 'progress' ? item.executionId : [item.executionId, item.priority, item.contentHash].join(':')
    if (item.priority !== 'progress' && reports.get(key)?.read()) return
    const lastObservationAt = event.sourceTurnId && lastLiveObservationAt(event.sourceSessionId, event.sourceTurnId, item.at)
    const ref = pointer(item.at, () => {
      const current = read()
      if (current) return { source: 'agent_task', status: current.status, summary: summarize(current.text), detail: current.text,
        ...(lastObservationAt && { lastObservationAt }) }
    })
    reports.delete(key)
    reports.set(key, { ...ref, priority: item.priority })
    if (item.priority === 'progress') schedule()
    else flush()
  }
  function changed(change: Change) {
    if ('retryChanged' in change) {
      if (!change.childTaskId) return schedule()
      const child = currentAgentTaskService()?.getForModel(sessionId, change.childTaskId)
      if (child) changed(child)
      return
    }
    if ('recipientSessionId' in change) return report(change)
    if ('parentSessionId' in change) {
      const execution = currentExecution(change)
      if (!execution || change.parentSessionId !== sessionId) return
      const { id, status, waitReason, goalId } = execution
      const taskId = change.id
      const retryAt = status === 'running' ? retryTime(change.childSessionId) : undefined
      const fingerprint = JSON.stringify([id, status, waitReason, retryAt])
      if (childStates.get(taskId) === fingerprint) return
      childStates.set(taskId, fingerprint)
      const at = retryAt ? Date.now() : execution.finishedAt ?? change.updatedAt
      queue(at, () => {
        const source = readAgentExecutionSource(getDb(), taskId, id)
        if (!source || source.revokedReason || source.parentSessionId !== sessionId || !allowed(source.sourceMessageId)) return
        const task = currentAgentTaskService()?.getForModel(sessionId, taskId)
        const latest = task && currentExecution(task)
        if (!latest || latest.id !== id || latest.status !== status || latest.waitReason !== waitReason
          || task.parentSessionId !== sessionId || childStates.get(taskId) !== fingerprint) return
        if (goalId) {
          const goal = currentChatGoalController()?.peekCurrent(sessionId)
          if (goal?.id !== goalId || goal.status === 'paused' || goal.status === 'ended'
            || goal.waitReason === 'user_stopped' || goal.waitReason === 'session_changed') return
        }
        if (status === 'running' && retryTime(task.childSessionId) !== retryAt) return
        if (retryAt) return { source: 'agent_task', status: 'waiting_retry', retryAt }
        const detail = status === 'completed' ? latest.result?.trim() : undefined
        const turn = source.admittedChildTurnIds.at(-1)
        const lastObservationAt = detail && turn && lastLiveObservationAt(task.childSessionId, turn, at)
        return { source: 'agent_task', status: waitReason ?? status, ...(detail && { summary: summarize(detail), detail }),
          ...(lastObservationAt && { lastObservationAt }) }
      }, status === 'completed' ? goalId : undefined)
      return
    }
    const goal = change.goal
    const paused = goal && goal.status !== 'ended' && goal.waitReason !== 'session_changed'
      && (goal.status === 'paused' || goal.waitReason === 'user_stopped')
    if (paused || !goal || goal.status === 'ended' || goal.waitReason === 'session_changed') {
      // Stopping work revokes its evidence. A still-authorized call can
      // distinguish that pause from completion of a later, independent reply.
      const key = paused ? JSON.stringify([goal.id, goal.intentRevision, goal.waitReason, getMainSessionRuntimeAuthorityGeneration(sessionId)]) : undefined
      if (lastGoal === key) return
      lastGoal = key
      lastProgress = undefined
      reportingWait = false
      state = undefined
      completedFor = undefined
      reports.clear()
      clearTimeout(timer)
      timer = undefined
      if (paused) flush()
      else send(null)
      return
    }
    const { id, intentRevision, status, waitReason, progress } = goal
    const fingerprint = JSON.stringify([id, intentRevision, status, waitReason, progress, goal.progressAt, goal.workCount])
    const settlingWait = reportingWait && !goal.activeWorkCount
    reportingWait = waitReason === 'model_blocked' && goal.activeWorkCount > 0
    if (lastGoal === fingerprint) {
      if (settlingWait) schedule()
      return
    }
    const hasCheckpoint = lastProgress !== undefined
    const resuming = lastGoal !== undefined && !hasCheckpoint
    lastGoal = fingerprint
    const checkpoint = JSON.stringify([id, progress, goal.progressAt])
    if (checkpoint !== lastProgress) {
      lastProgress = checkpoint
      progressAt = goal.progressAt ?? goal.updatedAt
      const turn = progress && goal.progressAt && allowed(goal.sourceMessageId) && runningGoalTurn(sessionId, id, progressAt)
      progressObservation = turn ? lastLiveObservationAt(sessionId, turn, progressAt) : undefined
      progressRevision = intentRevision
      progressWorkCount = goal.workCount
    }
    // A waiting child has its own receipt. Do not replace it with a bookkeeping transition.
    if (waitReason === 'approval' || waitReason === 'question') return
    if (waitReason === 'children' && hasCheckpoint || !progress) {
      if (state || reports.size || resuming) schedule()
      return
    }
    const checkpointAt = goal.progressAt ?? progressAt
    const lastObservationAt = progressObservation
    // A child can settle and resume its parent in the same batch. A status
    // change alone does not supersede that newer, independently readable result.
    if (status === 'running' && completedFor === id && state && state.at > checkpointAt && state.read()?.detail) return
    const startedAt = goal.runningSince
    queue(checkpointAt, () => {
      const goals = currentChatGoalController()
      const current = goals?.peekCurrent(sessionId)
      if (!current || current.id !== id || current.intentRevision !== intentRevision || current.progress !== progress
        || current.progressAt !== goal.progressAt
        || !allowed(current.sourceMessageId)) return
      // A previous wait can report missing input that resumed work has already
      // found. Keep older evidence available by handle without repeating it.
      const prior = progressRevision !== intentRevision || current.workCount > progressWorkCount
        || (current.runningSince ?? startedAt ?? 0) > checkpointAt
      const receipt = { source: 'goal' as const, ...(prior ? { historical: true as const } : { summary: summarize(progress) }),
        detail: progress, ...(lastObservationAt && { lastObservationAt }) }
      // Preserve the last dated checkpoint while a child runs. Its own receipt
      // supersedes this one, but entering the wait alone does not erase it.
      if (current.status === 'waiting' && current.waitReason === 'children') {
        return { ...receipt, status: 'children' }
      }
      if (current.status !== status || current.waitReason !== waitReason || status === 'running' && !goals?.continues(sessionId)) return
      return { ...receipt, status: waitReason ?? status,
        ...(waitReason === 'model_blocked' && goals?.waitingWake(current)) }
    })
  }
  // Joining a waiting objective must not require a new model turn. Seed only
  // the current, non-terminal projection, under the very same read checks.
  observers.set(sessionId, { changed, finding })
  try {
    const goal = currentChatGoalController()?.peekCurrent(sessionId)
    if (goal?.status === 'running' || goal?.status === 'waiting' || goal?.status === 'paused') changed({ sessionId, goal })
    if (retryTime(sessionId)) schedule()
    for (const task of currentAgentTaskService()?.runningChildren(sessionId) ?? []) {
      if (retryTime(task.childSessionId)) changed({ sessionId, retryChanged: true, childTaskId: task.taskId })
    }
  } catch { /* An unavailable session has no initial brief. */ }
  return () => {
    clearTimeout(timer)
    if (observers.get(sessionId)?.changed === changed) observers.delete(sessionId)
  }
}

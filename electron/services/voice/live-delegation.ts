// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { LivePerceptionOwnerIdentity, LiveVideoFrame } from '@shared/live/liveIslandState'
import { projectRendererChatSendParams, type normalizeQueuedChatSendRequest } from '../chat/dispatch/chat-user-turn-admission'
import { currentAgentTaskService } from '../harness/agents/agent-task-service'
import { currentChatGoalController } from '../harness/sessions/chat-goal-controller'
import { currentChatTurnControlService } from '../harness/sessions/chat-turn-control-service'
import { getDb, getSessionById } from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_TURNS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { getActiveMainSessionInputId, getActiveMainSessionOperationOwner } from '../session-operations/main-session-operation-admission'
import { livePerception } from './live-perception-coordinator'
import type { LiveVoiceCancelTaskResult, LiveVoiceSessionAgentBridge } from './live-session-contracts'
import { registerVoiceDelegation, voiceDelegationForInput } from './voice-delegated-turn'
import { voiceDiagnosticKeys } from './live-task-updates'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'

const VOICE_DELEGATION_DEDUPE_MS = 4_000

/** The session stop also pauses Goals and revokes unrelated work. A caller
 * may withdraw only its own additional input without triggering that fence. */
async function cancelVoiceRequest(sessionId: string, callId: string, requestId: string): Promise<LiveVoiceCancelTaskResult> {
  const control = currentChatTurnControlService()
  const snapshot = control?.read(sessionId)
  const own = (messageId?: string) => {
    const origin = voiceDelegationForInput(sessionId, messageId)
    return origin?.callId === callId && origin.requestId === requestId
  }
  const item = snapshot?.queue.find(entry => entry.id === requestId)
  if (control && snapshot && item?.voiceDelegated && own(item.send.userTurn.messageId) && item.status === 'queued') {
    control.act({ type: 'cancel', sessionId, itemId: item.id, expectedRevision: snapshot.revision })
    return { ok: true, stopped: false, taskStatus: 'withdrawn', requestId, summary: '已撤回这条排队的补充请求，其他任务不变。' }
  }
  const inputId = getActiveMainSessionInputId(sessionId)
  if (inputId && own(inputId)) {
    const { stopChatInput } = await import('../chat/dispatch/chat-runtime')
    if (livePerception.hangupState(sessionId, callId) === 'active' && await stopChatInput(sessionId, inputId)) {
      return { ok: true, stopped: true, taskStatus: 'cancelled', summary: '已停止这条请求，其他任务不变。' }
    }
  }
  // A safe-boundary handoff has already left the queue before the answer
  // exists. Only inspect retained input IDs from this session's running turn.
  const incorporated = () => {
    if (!snapshot?.active) return false
    const db = getDb()
    return resolveHarnessSessionTranscriptOwnerInDatabase(db, sessionId) === 'core_v1' && db.prepare(`
      SELECT input.value FROM ${HBS_HARNESS_CORE_TURNS_TABLE} AS turn, json_each(turn.steering_message_ids_json) AS input
      WHERE turn.session_id = ? AND turn.status = 'running'
    `).pluck().all(sessionId).some(id => typeof id === 'string' && own(id))
  }
  if ((item?.status === 'receiving' && own(item.send.userTurn.messageId)) || snapshot?.steering?.inputIds.some(own) || incorporated()) {
    return { ok: false, stopped: false, taskStatus: 'merged',
      error: '补充请求已并入当前回合，无法单独撤回。可转达更正，原任务仍在进行。' }
  }
  return { ok: true, stopped: false, taskStatus: 'already_settled', summary: '这条补充请求已不在执行，其他任务不变。' }
}

type Task = Parameters<LiveVoiceSessionAgentBridge['delegateTask']>[0]

/** One dispatch owner per Host bridge. Protocol receipts remain scoped to their call. */
export function createLiveDelegation({ prepare, owner }: {
  prepare: (input: Task, frame: LiveVideoFrame | undefined, rebound: boolean) => {
    send: ReturnType<typeof normalizeQueuedChatSendRequest>
    requestId: string
    lowered: boolean
  }
  owner: (sessionId: string) => LivePerceptionOwnerIdentity
}) {
  const recent = new Map<string, Map<number | undefined, number>>()
  const loweredStates = new Map<string, { activeLoweredRequestId?: string; reboundNext: boolean }>()
  const tasks: Pick<LiveVoiceSessionAgentBridge, 'delegateTask' | 'cancelTask'> = {
    async delegateTask(input) {
      const { sessionId, request, callId, modelTurn, deliverToChat, delivery, goalFromSpeech, includeFrame } = input
      const normalizedSessionId = sessionId.trim()
      const trimmedRequest = goalFromSpeech?.trim() || request.trim()
      if (!normalizedSessionId) {
        return { ok: false, error: '当前语音通话未绑定有效会话。' }
      }
      if (!trimmedRequest) {
        return { ok: false, error: '转交执行的任务内容不能为空。' }
      }
      if (!getSessionById(normalizedSessionId)) {
        loweredStates.delete(normalizedSessionId)
        return { ok: false, error: '目标聊天会话不存在或已被移除。' }
      }

      let rollback: (() => void) | undefined
      try {
        const current = callId ? livePerception.bindDelegation(normalizedSessionId, callId) : undefined
        const expired = { ok: false, error: '语音请求已失效，未派发任务。' }
        if (current && !current()) return expired
        const mode = delivery === 'queue' ? 'queue' : 'steer'
        const now = Date.now()
        for (const [key, turns] of recent) {
          for (const [turn, at] of turns) if (now - at >= VOICE_DELEGATION_DEDUPE_MS) turns.delete(turn)
          if (!turns.size) recent.delete(key)
        }
        const canonical = JSON.stringify([normalizedSessionId, callId, mode, deliverToChat === true, includeFrame !== false, trimmedRequest.normalize('NFC').replace(/\s+/gu, ' ')])
        const control = currentChatTurnControlService()
        // A repeated command in a different spoken turn is new input. Keep
        // the text-only guard if either side lacks a reliable turn identity.
        const turns = recent.get(canonical)
        if (callId && turns && (modelTurn === undefined || turns.has(undefined) || turns.has(modelTurn))
          && (control?.read(normalizedSessionId).active
          || getActiveMainSessionOperationOwner(normalizedSessionId) === 'chat_dispatch')) {
          return { ok: true, delivery: 'already_in_progress', summary: '该任务已在后台执行中，无需重复发起。' }
        }
        const accepted = (requestId: string, messageId?: string) => {
          rollback = undefined
          if (callId) {
            if (messageId) recordDiagnostic({ kind: 'voice_delegation', ...voiceDiagnosticKeys(normalizedSessionId, callId),
              voiceStage: 'input_bound', request: diagnosticKey(requestId), steerInput: diagnosticKey(normalizedSessionId, messageId) })
            const acceptedTurns = recent.get(canonical) ?? new Map<number | undefined, number>()
            acceptedTurns.set(modelTurn, now)
            recent.set(canonical, acceptedTurns)
          }
          if (mode === 'steer') livePerception.interruptWatchWait(normalizedSessionId)
        }
        const childTask = currentAgentTaskService()?.documentForChild(normalizedSessionId)
        if (childTask) {
          const requestId = `voice-followup-${randomUUID()}`
          const updated = currentAgentTaskService()!.followup(
            childTask.parentSessionId,
            childTask.id,
            requestId,
            trimmedRequest,
          )
          const execution = updated.executions.find(item => item.requestId === requestId)
          accepted(requestId, execution && 'agent-input:' + execution.id)
          if (execution) {
            registerVoiceDelegation(normalizedSessionId, 'agent-input:' + execution.id, trimmedRequest, callId, deliverToChat, requestId)
            if (mode === 'steer' && callId && livePerception.activeCall?.callId === callId) {
              livePerception.supersedeDesktopDecision(normalizedSessionId, 'agent-input:' + execution.id)
              livePerception.yieldDesktop?.(normalizedSessionId)
            }
          }
          return {
            ok: true,
            delivery: 'steered',
            requestId,
            summary: '已将语音指令同步给当前子任务会话。',
          }
        }

        const frame = includeFrame === false ? undefined : await livePerception.requestFreshFrame(normalizedSessionId, callId)
        if (current && !current()) return expired
        const wasBusy = control?.read(normalizedSessionId).active === true
        if (!wasBusy && callId) livePerception.finishCorrectionSpeech(callId)
        const loweredState = loweredStates.get(normalizedSessionId)
        const steeredActiveLowered = Boolean(wasBusy && mode === 'steer' && loweredState?.activeLoweredRequestId)
        const reboundActive = Boolean(loweredState?.reboundNext || steeredActiveLowered)
        const { send, requestId, lowered } = prepare({
          ...input, sessionId: normalizedSessionId, request: trimmedRequest,
        }, frame, reboundActive)
        const trackDelegationEffort = () => {
          if (steeredActiveLowered) {
            loweredStates.set(normalizedSessionId, { reboundNext: true })
          } else if (lowered) {
            loweredStates.set(normalizedSessionId, { activeLoweredRequestId: requestId, reboundNext: false })
          } else if (loweredState?.reboundNext) {
            loweredStates.delete(normalizedSessionId)
          }
        }
        // Queue consumers may read the origin synchronously. Reserve it only
        // after the send is valid, and revoke only a confirmed non-admission.
        const reserve = () => {
          const id = send.userTurn.messageId
          const forgetOrigin = registerVoiceDelegation(normalizedSessionId, id, trimmedRequest, callId, deliverToChat, requestId)
          rollback = forgetOrigin
          const detachFrame = frame && !(mode === 'queue' && wasBusy)
            ? livePerception.markAttachedInput(normalizedSessionId, id, frame,
                process.platform === 'win32' && !!callId && !wasBusy && mode !== 'queue')
            : undefined
          rollback = () => {
            if (control?.hasStoredInput(normalizedSessionId, id)) return
            try { detachFrame?.() } finally { forgetOrigin() }
          }
        }

        if (control) {
          reserve()
          if (goalFromSpeech && callId && !wasBusy && mode === 'steer') {
            const call = livePerception.activeCall
            const goals = currentChatGoalController()
            if (goals && call?.callId === callId && call.owner.sessionId === normalizedSessionId
              && call.owner.actorKind === 'chat' && call.owner.rootSessionId === normalizedSessionId
              && !control.read(normalizedSessionId).goal) {
              goals.create({ type: 'goal_create', sessionId: normalizedSessionId, goalId: requestId, send })
              accepted(requestId, send.userTurn.messageId)
              trackDelegationEffort()
              return { ok: true, delivery: 'started', requestId, summary: '持续目标已建立，普通对话不会结束目标。' }
            }
          }
          const after = control.enqueue({
            type: 'enqueue',
            sessionId: normalizedSessionId,
            mode,
            send,
          }, { voiceDelegated: true })
          accepted(requestId, send.userTurn.messageId)
          trackDelegationEffort()
          if (mode === 'steer' && callId && livePerception.activeCall?.callId === callId
            && (wasBusy || livePerception.desktopForCall(callId)?.scrolling)) {
            livePerception.supersedeDesktopDecision(normalizedSessionId, send.userTurn.messageId)
            livePerception.yieldDesktop?.(normalizedSessionId)
          }
          if (mode === 'steer' && wasBusy && after.pausedReason !== null) {
            try {
              control.act({
                type: 'send_now',
                sessionId: normalizedSessionId,
                itemId: requestId,
                expectedRevision: after.revision,
              })
            } catch {
              // Ignore if the active turn already claimed or settled the item.
            }
          }
          return {
            ok: true,
            delivery: !wasBusy ? 'started' : mode === 'queue' ? 'queued' : 'steered',
            requestId,
            summary: !wasBusy ? '已在当前会话启动任务执行。'
              : mode === 'queue' ? '已排队，当前任务结束后执行。'
                : '已将补充要求实时引导至当前正在运行的会话任务。',
          }
        }

        const projected = projectRendererChatSendParams(send)
        if (!projected.ok) {
          return {
            ok: false,
            error: projected.message ?? '无法在当前会话启动后台执行。',
          }
        }
        const { beginChatDispatchToSession } = await import('../chat/dispatch/chat-runtime')
        if (current && !current()) return expired
        reserve()
        const handle = beginChatDispatchToSession(projected.params)
        const admission = await handle.admission
        if (!admission.ok) {
          return {
            ok: false,
            error: 'errorMessage' in admission && typeof admission.errorMessage === 'string'
              ? admission.errorMessage
              : '无法在当前会话启动后台执行。',
          }
        }
        accepted(requestId, send.userTurn.messageId)
        trackDelegationEffort()
        return {
          ok: true,
          delivery: 'started',
          requestId,
          summary: '已在当前会话启动任务执行。',
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      } finally {
        try { rollback?.() } catch (error) { console.warn('[Live] 语音委派预留清理失败', error) }
      }
    },

    async cancelTask({ sessionId, callId, followupRequestId, scope }) {
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) {
        return { ok: false, stopped: false, error: '当前语音通话未绑定有效会话。' }
      }
      try {
        if (scope !== 'session') {
          const current = voiceDelegationForInput(normalizedSessionId, getActiveMainSessionInputId(normalizedSessionId))
          const target = followupRequestId ?? (callId && current?.callId === callId ? current.requestId : undefined)
          if (callId && target && livePerception.hangupState(normalizedSessionId, callId) === 'active'
            && target !== currentChatGoalController()?.peekCurrent(normalizedSessionId)?.id) {
            return await cancelVoiceRequest(normalizedSessionId, callId, target)
          }
          return { ok: true, stopped: false, taskStatus: 'already_settled', summary: '没有可单独撤回的请求，其他任务不变。' }
        }
        const { handleChatStop } = await import('../chat/dispatch/chat-runtime')
        if (callId && livePerception.hangupState(normalizedSessionId, callId) !== 'active') {
          return { ok: false, stopped: false, error: 'voice_cancel_scope_expired' }
        }
        const goal = currentChatGoalController()?.peekCurrent(normalizedSessionId)
        const wasActive = getActiveMainSessionOperationOwner(normalizedSessionId) === 'chat_dispatch'
          || goal?.status === 'running'
          || goal?.status === 'waiting' && goal.waitReason !== 'user_stopped' && goal.waitReason !== 'session_changed'
          || currentChatTurnControlService()?.read(normalizedSessionId).active === true
        livePerception.interruptDesktop?.(owner(normalizedSessionId))
        if (callId) await handleChatStop(normalizedSessionId, { originLiveCallId: callId })
        else await handleChatStop(normalizedSessionId)
        if (wasActive && loweredStates.get(normalizedSessionId)?.activeLoweredRequestId) {
          loweredStates.set(normalizedSessionId, { reboundNext: true })
        }
        return { ok: true, stopped: wasActive }
      } catch (err) {
        return {
          ok: false,
          stopped: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }

  return {
    ...tasks,
    reboundActive: (session: string) => loweredStates.get(session)?.reboundNext === true,
    reset: (session: string) => { loweredStates.delete(session) },
    settled(session: string, requestId: string, completed: boolean) {
      if (loweredStates.get(session)?.activeLoweredRequestId !== requestId) return
      if (completed) loweredStates.delete(session)
      else loweredStates.set(session, { reboundNext: true })
    },
  }
}

// SPDX-License-Identifier: MPL-2.0
import type { LiveDelegationEffortHint, LiveVoiceSessionAgentRouteHint } from '@shared/contracts/voiceRouting'
import { confirmsDesktopResume, desktopHandoffIntent, screenOnlyReply, spokenGoal, spokenSessionStop, voiceDesktopIntent, voiceDrawingTarget } from './live-call-intent'
import type { LiveDelegationReceipts } from './live-delegation-receipts'
import type { LivePerceptionCoordinator } from './live-perception-coordinator'
import { CANCEL_SESSION_TASK_TOOL_NAME, DELEGATE_TO_SESSION_AGENT_TOOL_NAME } from './live-prompts'
import { spokenReplyMode } from './live-reply-mode'
import type { VoiceScreenGuides } from './live-screen-guide'
import type { LiveVoiceSessionAgentBridge, LiveVoiceToolExecutor } from './live-session-contracts'

type Command = typeof DELEGATE_TO_SESSION_AGENT_TOOL_NAME | typeof CANCEL_SESSION_TASK_TOOL_NAME
type Context = Parameters<LiveVoiceToolExecutor>[2]
type Action = NonNullable<LiveVoiceSessionAgentBridge['desktopAction']>
type GestureOutcome = { kind: 'not_executed' } | { kind: 'handled'; receipt: Record<string, unknown> }

// A rejection, partial input or uncertain delivery must never become a second task.
async function runGesture(action: Action, request: Parameters<Action>[0]): Promise<GestureOutcome> {
  try {
    const receipt = await action(request)
    return receipt === undefined ? { kind: 'not_executed' } : { kind: 'handled', receipt }
  } catch {
    return { kind: 'handled', receipt: { ok: false, desktopHandoff: 'gesture', error: '桌面请求未能确认完成，请勿重复执行。' } }
  }
}

/** The command scope is one call, across model handoffs and reconnections. */
export function createLiveCommandRouter({ sessionId, bridge, perception, signal, delegations, guides, routeHint, requestHangup }: {
  sessionId: string
  bridge: LiveVoiceSessionAgentBridge
  perception: Pick<LivePerceptionCoordinator, 'microphoneSource' | 'windowPreparation' | 'releaseSpeechPause'
    | 'desktopForCall' | 'handoffDesktop' | 'speechPaused'>
  signal: AbortSignal
  delegations: LiveDelegationReceipts
  guides?: Pick<VoiceScreenGuides, 'cleared'> | undefined
  routeHint?: LiveVoiceSessionAgentRouteHint | undefined
  requestHangup: (callId: string) => Promise<void>
}) {
  const gestures = new Map<string, Promise<GestureOutcome>>()
  let sessionStopUsed = false

  async function route(toolName: Command, args: Record<string, unknown>, context: Context): Promise<Record<string, unknown>> {
    const currentSource = context.callId ? perception.microphoneSource(context.callId) : null
    const confirmedSpeech = currentSource && context.microphoneSource?.epoch === currentSource.epoch
      ? context.spokenRequest : undefined
    const stopAll = toolName === CANCEL_SESSION_TASK_TOOL_NAME && !context.followupRequestId && spokenSessionStop(confirmedSpeech)
    if (context.sessionId === sessionId && context.callId) {
      const local = confirmedSpeech && voiceDesktopIntent(confirmedSpeech)
      const canUseWindow = process.platform === 'win32' && !local && confirmedSpeech && currentSource
        && context.settledSpeech && !context.signal?.aborted && context.modelTurn !== undefined
        && toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && args.delivery !== 'queue'
        && args.deliverToChat !== true && args.includeFrame !== false && args.request === confirmedSpeech
      const gesture = local || (canUseWindow && confirmedSpeech && bridge.desktopAction
        ? await perception.windowPreparation.select(confirmedSpeech) : undefined)
      if (confirmedSpeech && currentSource && !context.pendingSpeech && !context.signal?.aborted
        && toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && confirmsDesktopResume(confirmedSpeech)
        && !currentSource.pausedSessionId && await perception.releaseSpeechPause(context.callId, currentSource.epoch, false)) {
        return { ok: true, desktopHandoff: 'resume', summary: '已解除暂停，请先核对进度。' }
      }
      if (gesture && currentSource && bridge.desktopAction && !context.signal?.aborted
        && args.delivery !== 'queue' && args.deliverToChat !== true
        && (toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME || gesture.kind === 'control' && gesture.action === 'stop')) {
        const turn = context.modelTurn === undefined ? context.inputItemId : String(context.modelTurn)
        const key = turn && context.callId + ':' + turn
        const prior = key ? gestures.get(key) : undefined
        if (!prior && gesture.kind === 'control' && gesture.action === 'resume'
          && (!currentSource.pausedSessionId || context.microphoneSource?.pausedSessionId !== currentSource.pausedSessionId)) {
          return { ok: false, desktopHandoff: 'gesture', error: '目标已变化，无法恢复滚动。' }
        }
        const execution = prior ?? runGesture(bridge.desktopAction, {
          sessionId, callId: context.callId, source: currentSource.epoch, intent: gesture,
          ...('current' in gesture && { signal: context.signal ?? signal }),
        })
        if (key) gestures.set(key, execution)
        const outcome = await execution
        if (outcome.kind === 'handled') {
          if (!prior && outcome.receipt.ok && gesture.kind === 'control' && gesture.action === 'clear_annotations') guides?.cleared()
          return outcome.receipt
        }
      }
      const words = toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME ? args.request : args.reason
      const action = !stopAll && typeof words === 'string' && desktopHandoffIntent(words)
      const spoken = context.spokenRequest ?? ''
      if (action && (action === 'pause' || perception.desktopForCall(context.callId)?.status === 'paused')) {
        const authorized = action === 'pause'
          ? !spoken || desktopHandoffIntent(spoken) === 'pause'
          : toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && confirmsDesktopResume(confirmedSpeech ?? '')
            && !!currentSource?.pausedSessionId && context.microphoneSource?.pausedSessionId === currentSource.pausedSessionId
        const ok = !context.signal?.aborted && authorized
          && await perception.handoffDesktop(context.callId, sessionId, action)
        return { ok, desktopHandoff: action, ...(ok
          ? { summary: action === 'pause' ? '已暂停桌面操作，请你接管。通话保持中。' : '已恢复桌面控制，需要先核对当前画面。' }
          : { error: '未能在当前通话中切换桌面控制，请核对灵动岛的桌面状态。' }) }
      }
    }
    if (toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME) {
      // A presentation command cannot become a background action, including
      // when the model emits a tool before the independent microphone final.
      if ((typeof args.request === 'string' && (!context.replyModeVerified || args.request !== confirmedSpeech) && spokenReplyMode(args.request) !== undefined)
        || (!context.replyModeVerified && confirmedSpeech && spokenReplyMode(confirmedSpeech) !== undefined)) {
        return { ok: true, silent: true, desktopHandoff: 'conversation', summary: 'Reply mode is handled by the call.' }
      }
      const targetSessionId = context.sessionId?.trim() ?? ''
      if (!targetSessionId) {
        return { ok: false, error: 'No active chat session is bound to this voice call.' }
      }
      if (context.signal?.aborted || signal.aborted) return { ok: false, error: 'voice_request_cancelled' }
      const drawing = voiceDrawingTarget(confirmedSpeech)
      const requestText = typeof args.request === 'string' ? args.request.trim() : ''
      const delegatedRequest = (drawing === 'canvas' || drawing === 'drawing') && confirmedSpeech && voiceDrawingTarget(requestText) === 'guide'
        ? confirmedSpeech.trim() : requestText
      if (!delegatedRequest) {
        return { ok: false, error: 'request is required' }
      }
      const effortHint: LiveDelegationEffortHint | undefined =
        args.effortHint === 'low' || args.effortHint === 'default' ? args.effortHint : undefined
      const outcome = await bridge.delegateTask({
        sessionId: targetSessionId,
        request: screenOnlyReply(confirmedSpeech) && !screenOnlyReply(delegatedRequest)
          ? delegatedRequest + '（仅在屏幕上回复，不要出声。）' : delegatedRequest,
        callId: context.callId, deliverToChat: args.deliverToChat === true,
        ...(args.includeFrame === false && { includeFrame: false }),
        ...(confirmedSpeech && { goalFromSpeech: spokenGoal(confirmedSpeech) }),
        // A synthetic tool-only response may have its own modelTurn. It
        // must not count as a fresh instruction from the microphone.
        ...(context.modelTurn !== undefined && (context.spokenRequest?.trim() || context.inputItemId)
          ? { modelTurn: context.modelTurn } : {}),
        ...(args.delivery === 'queue' || args.delivery === 'steer' ? { delivery: args.delivery } : {}),
        ...(effortHint ? { effortHint } : {}),
        ...(args.framelessDelegation === true ? { framelessDelegation: true } : {}),
        routeHint,
      })
      delegations.accepted(outcome)
      if (perception.speechPaused && outcome.ok && (outcome.delivery === 'steered' || outcome.delivery === 'started')
        && args.delivery !== 'queue' && context.callId && confirmedSpeech && currentSource
        // RTC may timestamp a delegation at the start of its last caption.
        // Only matching, settled microphone input can replace a speech hold.
        && (!context.pendingSpeech || (context.settledSpeech && args.request === confirmedSpeech))) {
        await perception.releaseSpeechPause(context.callId, currentSource.epoch, true)
      }
      if (context.callId && outcome.delivery === 'hangup_requested') await requestHangup(context.callId)
      return { ...outcome }
    }
    const targetSessionId = context.sessionId?.trim() ?? ''
    if (!targetSessionId) {
      return { ok: false, stopped: false, error: 'No active chat session is bound to this voice call.' }
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
    const scope = args.scope
    if (scope !== undefined && scope !== 'followup' && scope !== 'session') {
      return { ok: false, stopped: false, error: 'invalid_cancel_scope' }
    }
    // A tool retry, an input ID or speech from an old microphone epoch
    // cannot authorize a whole-session stop. Consume that grant once.
    const staleSource = context.microphoneSource !== undefined && (!currentSource || context.microphoneSource?.epoch !== currentSource.epoch)
    if (context.signal?.aborted || sessionStopUsed || staleSource
      || scope === 'session' && !confirmedSpeech?.trim()) {
      return { ok: false, stopped: false, error: 'voice_cancel_scope_expired',
        summary: '本次调用未关联当前发言，未停止整个任务。' }
    }
    if (scope === 'session' && !stopAll) {
      return { ok: false, stopped: false, error: 'voice_cancel_scope_unconfirmed', summary: '未确认停止整个任务，原目标不变。' }
    }
    // Resolve the original input in the bridge even if a newer request
    // was admitted while the caller was still speaking.
    const pending = delegations.pending
    const target = stopAll ? undefined : context.followupRequestId ?? delegations.target
    if (stopAll) sessionStopUsed = true
    const resolvedScope = stopAll ? 'session' : 'followup'
    const outcome = await bridge.cancelTask({
      sessionId: targetSessionId, callId: context.callId,
      reason, scope: resolvedScope, followupRequestId: target,
    })
    if (outcome.ok && (stopAll || target === pending)) delegations.withdrawn(pending)
    return { ...outcome, scope: resolvedScope }
  }

  return {
    route,
    speechBoundary() { sessionStopUsed = false },
    clearGestures() { gestures.clear() },
  }
}

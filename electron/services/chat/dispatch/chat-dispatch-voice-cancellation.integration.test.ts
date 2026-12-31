// SPDX-License-Identifier: MPL-2.0
import { catalogCall, createCoreProfileSession, harness, installChatDispatchHarnessLifecycle, ONE_PIXEL_PNG_BASE64 } from './test-support/chat-dispatch-harness'
import { describe, expect, it, vi } from 'vitest'
import { UPDATE_CHAT_GOAL_TOOL_NAME } from '@shared/chat/chatGoalTools'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { livePerception } from '../../voice/live-perception-coordinator'
import { createHostLiveVoiceSessionAgentBridge } from '../../voice/live-session-context-bridge'
import { observeLiveWork } from '../../voice/live-background-work'
import { LiveTaskHandoff } from '../../voice/live-task-updates'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { open, promise }
}

describe('voice requests during independent work', () => {
  installChatDispatchHarnessLifecycle('voice-cancellation-')

  it.runIf(process.platform === 'win32')('binds the live window token to the first active input without a routing request', async () => {
    const { getActiveMainSessionInputId } = await import('../../session-operations/main-session-operation-admission')
    const sessionId = 'live-window-input'
    const windowId = 'hwnd:0x12'
    harness.providerName = 'openai-responses'
    harness.requestedModel = 'gpt-6.1-terra'
    createCoreProfileSession(sessionId, 'Live window')
    const bridge = createHostLiveVoiceSessionAgentBridge()
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const observed: unknown[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      const parts = request.messages.at(-1)!.content
      const body = parts.map(part => part.type === 'text' ? part.text : '').join('')
      const token = /live_frame="([^"]+)"/u.exec(body)?.[1]
      const input = getActiveMainSessionInputId(sessionId)
      observed.push({ frame: parts.some(part => part.type === 'image'), window: body.includes(windowId),
        active: livePerception.bindWindowInput(sessionId, input, windowId, token)?.valid() })
      yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      livePerception.authorizeSource(callId!, { sourceKind: 'window', windowId })
      expect(livePerception.tap({ callId, frame: { sourceKind: 'window', width: 1, height: 1,
        capturedAt: Date.now(), mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } })).toBe(true)
      expect(await bridge.delegateTask({ sessionId, callId, request: '按顺序点击数字', delivery: 'steer',
        routeHint: { apiProvider: 'openai', model: 'gpt-6.1-terra' } })).toMatchObject({ delivery: 'started' })
      await vi.waitFor(() => expect(currentChatTurnControlService()!.read(sessionId).active).toBe(false), { timeout: 3000 })
      expect(observed).toEqual([{ frame: true, window: true, active: true }])
    } finally { livePerception.end(callId!) }
  })

  it.each([
    ['google', 'gemini-helium', 'original'],
    ['openai', 'gpt-6.1-terra', 'auto'],
  ] as const)('projects live screenshots for both new and steered %s requests', async (apiProvider, model, detail) => {
    const sessionId = 'live-frame-' + apiProvider
    harness.providerName = apiProvider === 'google' ? 'google-generate-content' : 'openai-responses'
    harness.requestedModel = model
    createCoreProfileSession(sessionId, 'Live frame')
    const control = currentChatTurnControlService()!
    const bridge = createHostLiveVoiceSessionAgentBridge()
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const take = gate()
    const frames: unknown[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      frames.push(request.messages.at(-1)?.content.find(part => part.type === 'image'))
      await take.promise
      const inputs = await request.steering!.receive()
      frames.push(inputs[0]?.message.find(part => part.type === 'image'))
      yield { type: 'steering', inputs, status: 'accepted' }
      yield { type: 'steering', inputs, status: 'applied' }
      yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      livePerception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      const send = (request: string) => {
        expect(livePerception.tap({ callId: callId!, frame: { sourceKind: 'screen', width: 1, height: 1,
          capturedAt: Date.now(), mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } })).toBe(true)
        return bridge.delegateTask({ sessionId, callId, request, routeHint: { apiProvider, model }, delivery: 'steer' })
      }
      expect(await send('Check the canvas.')).toMatchObject({ delivery: 'started' })
      await vi.waitFor(() => expect(frames).toHaveLength(1))
      expect(await send('Check the toolbar too.')).toMatchObject({ delivery: 'steered' })
      take.open()
      await vi.waitFor(() => expect(control.read(sessionId).active).toBe(false), { timeout: 3000 })
      expect(frames).toMatchObject([{ name: 'live.png', detail }, { name: 'live.png', detail }])
    } finally {
      take.open()
      livePerception.end(callId!)
    }
  })

  it('projects a pause on join without sharing the old checkpoint or restarting the Goal', async () => {
    const sessionId = 'join-paused'
    harness.providerName = 'openai-compatible-deepseek'
    createCoreProfileSession(sessionId, 'Original task')
    const goals = currentChatGoalController()!
    const control = currentChatTurnControlService()!
    let requests = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      if (++requests === 1) yield catalogCall('wait', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'Private checkpoint.' })
      else yield { type: 'text_delta', delta: 'Waiting.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'original-request', content: 'Check status.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'original-user', displayContent: 'Check status.' },
    } })
    await vi.waitFor(() => expect(control.read(sessionId)).toMatchObject({ active: false, goal: { waitReason: 'model_blocked' } }))
    const act = (action: 'pause' | 'end') => goals.act({ type: 'goal_action', sessionId, goalId: 'original', action })
    act('pause')
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    let allowed = true
    const before = requests
    const detach = observeLiveWork(sessionId, callId!, update => handoff.observe(update), () => allowed, text => text)
    try {
      expect(handoff.workBrief('changes')).toMatchObject({ mainTask: { kind: 'paused' } })
      expect(handoff.workBrief('changes')).toBeUndefined()
      handoff.observe({ callId, requestId: 'side', kind: 'completed', status: 'completed', summary: 'Independent answer.', triggerVoiceResponse: true })
      const brief = handoff.workBrief('requested')
      expect(brief).toMatchObject({ mainTask: { kind: 'paused' }, reply: { kind: 'completed', summary: 'Independent answer.' } })
      expect(JSON.stringify(brief)).not.toMatch(/checkpoint|original-user|taskId/u)
      allowed = false
      expect(handoff.workBrief('requested')).toBeUndefined()
      expect(handoff.currentBrief()).toBeUndefined()
      allowed = true
      act('end')
      expect(handoff.workBrief('requested')).toBeUndefined()
      expect(handoff.currentBrief()).toBeUndefined()
      expect(requests).toBe(before)
    } finally {
      detach()
      livePerception.end(callId!)
    }
  })

  it.each(['queued', 'steered', 'retained', 'settled', 'standalone', 'session'])('cancels only the requested scope (%s)', async mode => {
    const sessionId = 'scope-' + mode
    harness.providerName = 'openai-compatible-deepseek'
    createCoreProfileSession(sessionId, 'Original task')
    const control = currentChatTurnControlService()!
    const goals = currentChatGoalController()!
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const bridge = createHostLiveVoiceSessionAgentBridge()
    const start = gate(), take = gate(), accepted = gate(), release = gate()
    let step = 0
    let side = false
    const idle = () => vi.waitFor(() => expect(control.read(sessionId).active).toBe(false), { timeout: 3000 })
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (side) {
        accepted.open()
        request.signal.addEventListener('abort', release.open, { once: true })
        await release.promise
        return
      }
      if (++step === 1) {
        start.open()
        await take.promise
        if (mode !== 'queued' && mode !== 'standalone' && mode !== 'retained') {
          const inputs = await request.steering!.receive()
          yield { type: 'steering', inputs, status: 'accepted' }
          accepted.open()
          request.signal.addEventListener('abort', release.open, { once: true })
          await release.promise
          if (request.signal.aborted) return
          yield { type: 'steering', inputs, status: 'applied' }
        }
        yield catalogCall('first', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'First check complete.' })
      } else if (step === 2 && mode === 'retained') {
        accepted.open()
        request.signal.addEventListener('abort', release.open, { once: true })
        await release.promise
        if (request.signal.aborted) return
        yield { type: 'text_delta', delta: 'Draft reviewed.' }
      } else if (step === 3) {
        yield catalogCall('next', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'More input pending.' })
      } else if (step < 6) yield { type: 'text_delta', delta: 'Waiting for another record.' }
      else throw new Error('unexpected_continuation')
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
        sessionId, requestId: 'original-request', content: 'Review the records.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'original-user', displayContent: 'Review the records.' },
      } })
      await start.promise
      // A voice tool without a live request must not fall back to stopping
      // an unrelated foreground Goal.
      expect(await bridge.cancelTask({ sessionId, callId })).toMatchObject({ stopped: false, taskStatus: 'already_settled' })
      expect(goals.peekCurrent(sessionId)?.status).toBe('running')
      expect(await bridge.cancelTask({ sessionId, callId: 'expired', scope: 'session' })).toMatchObject({ stopped: false })
      if (mode === 'standalone') {
        take.open()
        await idle()
        side = true
      }
      const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
      const receipt = await bridge.delegateTask({ sessionId, callId, request: 'Read my draft.', delivery: mode === 'queued' ? 'queue' : 'steer' })
      expect(receipt.delivery).toBe(mode === 'standalone' ? 'started' : mode === 'queued' ? 'queued' : 'steered')
      const followupRequestId = receipt.requestId
      if (mode !== 'queued') {
        take.open()
        await accepted.promise
      }
      if (mode === 'settled') {
        release.open()
        await idle()
        expect(goals.readCurrent(sessionId)?.waitReason).toBe('model_blocked')
      }
      const merged = mode === 'steered' || mode === 'retained'
      const before = control.read(sessionId)
      if (mode === 'retained') expect(before).toMatchObject({ active: true, queue: [] })
      expect(await bridge.cancelTask({ sessionId, callId: 'unrelated', followupRequestId })).toMatchObject({ stopped: false })
      expect(control.read(sessionId)).toEqual(before)
      const result = await bridge.cancelTask({ sessionId, callId, ...(mode === 'session' ? { scope: 'session' as const }
        : mode === 'standalone' ? {} : { followupRequestId }) })
      if (mode === 'session') {
        expect(result.stopped).toBe(true)
        expect(goals.readCurrent(sessionId)?.waitReason).toBe('user_stopped')
        return
      }
      expect(result.taskStatus).toBe(merged ? 'merged' : mode === 'settled' ? 'already_settled'
        : mode === 'standalone' ? 'cancelled' : 'withdrawn')
      if (mode === 'queued' || merged) expect(control.read(sessionId).active).toBe(true)
      if (mode === 'queued') expect(control.read(sessionId).queue).toEqual([])
      if (merged) expect(result.ok).toBe(false)
      take.open()
      release.open()
      await idle()
      expect(goals.readCurrent(sessionId)).toMatchObject({ id: 'original', status: 'waiting', waitReason: 'model_blocked' })
      expect(getMainSessionRuntimeAuthorityGeneration(sessionId)).toBe(generation)
      expect(control.read(sessionId).pausedReason).toBeNull()
      if (mode === 'settled') {
        expect(await bridge.cancelTask({ sessionId, callId, scope: 'session' })).toMatchObject({ ok: true, stopped: true })
        expect(goals.peekCurrent(sessionId)?.waitReason).toBe('user_stopped')
      }
    } finally {
      take.open()
      release.open()
      livePerception.end(callId!)
    }
  })
})

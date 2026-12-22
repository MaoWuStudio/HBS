// SPDX-License-Identifier: MPL-2.0
import {
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
} from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import { type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { traceVoiceTool } from './live-task-updates'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { projectDiagnostic } from '../harness/runtime-events/diagnostic-events'

describe('Live voice desktop handoff, sharing and progress', () => {
  installLiveVoiceCleanup()

  it('keeps a matched page result available without an extra response or another call’s reference', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'wiki'
    const events: LiveVoiceEventDto[] = []
    const listeners: Array<(update: import('./live-voice-session-service').LiveVoiceSessionUpdate) => void> = []
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), subscribeSessionUpdates: (_, listener) => {
        listeners.push(listener)
        return () => {}
      } }, persistTurn: async () => true, onEvent: event => events.push(event),
    })
    try {
      const { sent } = ws.sockets[0]!
      const text = '段落'.repeat(320) + 'Alpha 系列'
      const update = { kind: 'completed' as const, status: 'completed' as const, summary: '已读取页面', triggerVoiceResponse: true }
      const start = sent.length
      const eventCount = events.length
      listeners[0]!({ ...update, callId: 'old', summary: '旧通话' })
      listeners[0]!({ ...update, callId: 'old', kind: 'failed', status: 'failed' })
      manager.pushSessionUpdate(sessionId, { ...update, callId: 'old' })
      manager.pushSessionUpdate(sessionId, { ...update, reference: { callId: 'old', text } })
      expect(sent).toHaveLength(start)
      expect(events).toHaveLength(eventCount)
      manager.pushSessionUpdate(sessionId, { ...update, reference: { callId: callId!, text } })
      expect(sent.slice(start)).toMatchObject([
        { type: 'conversation.item.create', item: { content: [{ text: expect.stringContaining(text) }, { text: expect.stringContaining('已读取页面') }] } },
        { type: 'response.create' },
      ])
      expect(events.at(-1)).toMatchObject({ type: 'delegation_status', status: 'completed' })
    } finally { await manager.shutdownAll() }
  })

  it.each([false, true])('pins delayed delegation receipts to their own utterance (prior acknowledgement %s)', async acknowledged => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const persisted: Array<[string, boolean]> = []
    const spy = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    let accept!: () => void
    const gate = new Promise<void>(resolve => { accept = resolve })
    try {
      await manager.startSession({ sessionId: 'pinned' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask: async () => { await gate; return { ok: true, delivery: 'started' } }, cancelTask: vi.fn() },
        onEvent: event => events.push(event),
        persistTurn: async turn => { persisted.push([turn.userText, !!turn.liveVoiceCallTurn?.delegated]); return true },
      })
      const { serverSendJson: send } = ws.sockets[0]!
      for (const id of ['a', 'b']) {
        send({ type: 'input_audio_buffer.speech_started', item_id: id })
        send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: id })
        send({ type: 'response.created', response: { id } })
        if (acknowledged || id === 'b') send({ type: 'response.output_audio_transcript.done', item_id: 'answer-' + id, transcript: 'ok' })
        if (id === 'a') send({ type: 'response.function_call_arguments.done', name: 'delegate_to_session_agent',
          response_id: id, call_id: 'task-a', arguments: JSON.stringify({ request: '打开网页' }) })
        send({ type: 'response.done', response: { id } })
      }
      accept()
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_call' && e.status === 'completed')).toBe(true))
      const diagnostics = spy.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 }))
      expect(diagnostics.find(row => row?.voiceStage === 'accepted')).toMatchObject({ modelTurn: 0, voiceDelegated: true })
      expect(diagnostics.some(row => row?.modelTurn === 0 && row.voiceDelegated === false)).toBe(false)
      expect(events.filter(e => e.type === 'turn_sealed')).toHaveLength(2)
    } finally { accept(); await manager.shutdownAll(); spy.mockRestore() }
    expect(persisted).toEqual([['a', true], ['b', false]])
  })

  it('records admissions and rejected attempts without voice text or raw identifiers', async () => {
    const spy = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const dispatch = traceVoiceTool(vi.fn()
        .mockResolvedValueOnce({ ok: true, delivery: 'steered', requestId: 'private-request' })
        .mockResolvedValueOnce({ ok: false, error: 'private-error' }))
      for (let i = 0; i < 2; i++) await dispatch('delegate_to_session_agent', { request: 'private-text' },
        { callId: 'private-call', sessionId: 'private-session' })
      const receipts = spy.mock.calls.map(([value]) => projectDiagnostic({ ...value, time: 1 }))
      expect(receipts.map(item => item?.voiceStage)).toEqual(['requested', 'accepted', 'requested', 'rejected'])
      expect(receipts[1]?.voiceDelivery).toBe('steered')
      expect(JSON.stringify(receipts)).not.toContain('private-')
    } finally { spy.mockRestore() }
  })

  it('coalesces recent distinct steps and retires timers and duplicate history with their task or call', async () => {
    vi.useFakeTimers()
    const perception = new LivePerceptionCoordinator()
    const progress = perception.progress = vi.fn()
    const sessionId = 'owner'
    const { callId } = await perception.start({ sessionId, rootSessionId: sessionId, actorLabel: sessionId, actorKind: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const step = (stepTitle: string) => perception.reportExecutionProgress(sessionId, {
      kind: 'step', toolName: 'act', targetTitle: '窗口', stepTitle,
    })
    try {
      perception.reportExecutionProgress('other', { kind: 'phase_narration', summary: '其他会话' })
      for (const title of ['旧步骤', '打开', '切换', '切换', '确认']) step(title)
      vi.advanceTimersByTime(2_499)
      expect(progress).not.toHaveBeenCalled()
      perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '我先核对一下' })
      expect(progress).toHaveBeenCalledExactlyOnceWith(callId, {
        kind: 'progress', status: 'working', triggerVoiceResponse: true, summary: '我先核对一下',
      })
      vi.advanceTimersByTime(1)
      expect(progress).toHaveBeenLastCalledWith(callId, {
        kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '[执行进展] 窗口：打开 → 切换 → 确认',
      })
      for (const title of ['打开', '切换', '确认']) step(title)
      vi.advanceTimersByTime(2_500)
      expect(progress).toHaveBeenCalledTimes(2)
      for (const status of ['completed', 'failed', 'cancelled'] as const) {
        progress.mockClear()
        const oldTask = perception.bindExecutionProgress(sessionId)!
        step('未发送')
        perception.event({ type: 'delegation_status', sessionId, callId: callId!, status })
        oldTask({ kind: 'step', toolName: 'act', result: '迟到的失败' })
        oldTask({ kind: 'phase_narration', summary: '迟到的意图' })
        vi.advanceTimersByTime(2_500)
        expect(progress).not.toHaveBeenCalled()
        for (const title of ['打开', '切换', '确认']) step(title)
        vi.advanceTimersByTime(2_500)
        expect(progress).toHaveBeenCalledOnce()
      }
      step('取消')
      perception.revoke(sessionId, callId)
      expect(vi.getTimerCount()).toBe(0)
      step('挂断')
      expect(vi.getTimerCount()).toBe(1)
      perception.end(callId!)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      perception.end(callId!)
      vi.useRealTimers()
    }
  })

  it('keeps WebRTC progress on the active delegation, respects speech and never delays urgent updates', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const sessionId = 'rtc-progress'
    const started = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
      onEvent: event => events.push(event), fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const narrate = (type: string) => {
      perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '我去看下一页' })
      expect(events.at(-1)).toMatchObject({ type: 'rtc_command', command: { type, delegation_id: 'ongoing' } })
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await send({ type: 'session.started' })
      await send({ type: 'session.delegation.created', delegation: { id: 'explicit',
        arguments: { request: '继续往下走', delivery: 1 } } })
      expect(delegateTask.mock.calls.at(-1)?.[0]).not.toHaveProperty('delivery')
      await send({ type: 'session.delegation.created', delegation: { id: 'ongoing', request: '按计划进行', continuous: true } })
      expect(delegateTask.mock.calls.at(-1)?.[0]).not.toHaveProperty('continuous')
      delegateTask.mockResolvedValueOnce({ ok: true, delivery: 'queued', requestId: 'later' })
      await send({ type: 'session.delegation.created', delegation: { id: 'later-id', request: '稍后处理', delivery: 'queue' } })
      narrate('session.commentary.append')
      expect(events.at(-1)).toMatchObject({ command: { content: expect.stringContaining('kind=progress') } })
      narrate('session.thinking.append')
      clock.mockReturnValue(109_000)
      await send({ type: 'session.output_transcript.delta', delta: '好的' })
      narrate('session.thinking.append')
      await send({ type: 'session.output_audio.done' })
      clock.mockReturnValue(116_999)
      narrate('session.thinking.append')
      clock.mockReturnValue(117_001)
      narrate('session.commentary.append')
      clock.mockReturnValue(126_000)
      await send({ type: 'session.input_transcript.delta', delta: '等等' })
      narrate('session.thinking.append')
      await send({ type: 'session.output_transcript.delta', delta: '我在听' })
      await send({ type: 'response.done' })
      clock.mockReturnValue(135_000)
      narrate('session.commentary.append')
      expect(events).toContainEqual(expect.objectContaining({ type: 'turn_sealed', userText: '等等', assistantText: '我在听' }))
      clock.mockReturnValue(144_000)
      await send({ type: 'input_audio_buffer.speech_started' })
      narrate('session.thinking.append')
      await send({ type: 'input_audio_buffer.speech_stopped' })
      narrate('session.commentary.append')
      for (const [kind, status] of [['approval', 'waiting_approval'], ['question', 'waiting_question'], ['completed', 'completed']] as const) {
        manager.pushSessionUpdate(sessionId, { kind, status, summary: '紧急更新', triggerVoiceResponse: true })
        expect(events.at(-1)).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'ongoing' } })
      }
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '步骤', triggerVoiceResponse: false })
      expect(events.at(-1)).toMatchObject({ command: { type: 'session.thinking.append', delegation_id: null } })
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', requestId: 'later', summary: '后续结果', triggerVoiceResponse: true })
      expect(events.at(-1)).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'later-id' } })
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps compaction silent and ignores completion of superseded or cancelled attempts', async () => {
    const live = new LivePerceptionCoordinator()
    const sessionId = 'compacting'
    const { callId } = await live.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const progress = live.progress = vi.fn()
    try {
      expect(live.startCompaction('other')).toBeUndefined()
      const old = live.startCompaction(sessionId)!
      const done = live.startCompaction(sessionId)!
      old(false)
      expect(live.snapshot().phase).toBe('compacting')
      live.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '过时的进度' })
      done(true)
      expect(progress).toHaveBeenCalledTimes(3)
      expect(progress).toHaveBeenLastCalledWith(callId, expect.objectContaining({ triggerVoiceResponse: false,
        summary: expect.stringContaining('压缩已结束') }))
      const cancelled = live.startCompaction(sessionId)!
      live.event({ type: 'delegation_status', callId: callId!, sessionId, status: 'cancelled' })
      cancelled(true)
      expect(live.snapshot().phase).not.toBe('compacting')
      expect(progress).toHaveBeenCalledTimes(4)
    } finally { live.end(callId!) }
  })

  it('distinguishes a retained desktop between tools from observing and sending input', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const state = { ...createIdleComputerUseStatusSnapshot(), status: 'running' as const, sessionId: 's', rootSessionId: 's' }
    for (const activeToolName of ['observe', null, 'act', null, 'inspect_visual', 'window_manage'] as const) {
      live.setDesktop({ ...state, activeToolName })
      const desktop = live.snapshot().desktopControl
      expect(Boolean(desktop?.observing)).toBe(activeToolName === 'observe' || activeToolName === 'inspect_visual')
      expect(Boolean(desktop?.betweenSteps)).toBe(activeToolName === null)
    }
  })

  it('routes a spoken handoff and resume to the bound desktop without cancelling the task or call', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'handoff'
    const delegateTask = vi.fn(), cancelTask = vi.fn()
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask }, persistTurn: async () => true,
    })
    const desktop = { ...createIdleComputerUseStatusSnapshot(), sessionId: 'active-child', rootSessionId: sessionId }
    const change = live.controlDesktop = vi.fn(async (_id: string, action: 'pause' | 'resume') => {
      live.setDesktop({ ...desktop, status: action === 'pause' ? 'paused' : 'running' })
      return true
    })
    try {
      live.setDesktop({ ...desktop, status: 'running' })
      expect(await live.handoffDesktop('expired', sessionId, 'pause')).toBe(false)
      expect(await live.handoffDesktop(callId!, 'other', 'pause')).toBe(false)
      const { serverSendJson: receive } = ws.sockets[0]!
      for (const [id, request] of [['pause', '这个验证码我自己来'], ['resume', '好了，你继续吧']] as const) {
        if (id === 'resume') {
          for (const [index, transcript] of ['继续说刚才的故事', '继续', '不要恢复桌面操作', '我自己来'].entries()) {
            receive({ type: 'input_audio_buffer.speech_started' })
            receive({ type: 'input_audio_buffer.speech_stopped' })
            receive({ type: 'conversation.item.input_audio_transcription.completed', transcript })
            receive({ type: 'response.created', response: { id: 'mismatch-' + index } })
            receive({ type: 'response.function_call_arguments.done', call_id: 'wrong-' + index, name: 'delegate_to_session_agent',
              arguments: JSON.stringify({ request: '继续' }) })
            receive({ type: 'response.done' })
            expect(live.snapshot().desktopControl?.status).toBe('paused')
          }
          expect(change).toHaveBeenCalledOnce()
        }
        receive({ type: 'input_audio_buffer.speech_started' })
        receive({ type: 'input_audio_buffer.speech_stopped' })
        receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: request })
        receive({ type: 'response.created', response: { id } })
        receive({ type: 'response.function_call_arguments.done', call_id: id, name: 'delegate_to_session_agent',
          arguments: JSON.stringify({ request }) })
        await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(desktop.sessionId, id))
        expect(live.snapshot().desktopControl?.status).toBe(id === 'pause' ? 'paused' : 'running')
        receive({ type: 'response.done' })
      }
      expect(change).toHaveBeenCalledTimes(2)
      const hear = (item: string, words: string) => receive({
        type: 'conversation.item.input_audio_transcription.completed', item_id: item, transcript: words,
      })
      receive({ type: 'input_audio_buffer.speech_started', item_id: 'new' })
      receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'new', delta: '我自己来' })
      hear('older', '我自己来')
      expect(change).toHaveBeenCalledTimes(2)
      receive({ type: 'input_audio_buffer.speech_stopped' })
      hear('new', '我自己来。')
      expect(change).toHaveBeenCalledTimes(3)
      expect(live.snapshot().phase).toBe('paused')
      receive({ type: 'response.created', response: { id: 'after-pause' } })
      receive({ type: 'response.function_call_arguments.done', call_id: 'duplicate', name: 'cancel_session_task', arguments: '{}' })
      receive({ type: 'response.done' })
      receive({ type: 'input_audio_buffer.speech_started', item_id: 'resume' })
      receive({ type: 'input_audio_buffer.speech_stopped' })
      hear('resume', '好了，你继续吧。')
      expect(change).toHaveBeenCalledTimes(4)
      expect(live.snapshot().desktopControl?.status).toBe('running')
      expect(delegateTask).not.toHaveBeenCalled()
      expect(cancelTask).not.toHaveBeenCalled()
      expect(live.snapshot().call?.callId).toBe(callId)
    } finally { await manager.shutdownAll() }
  })

  it('refuses control of another child or root and invalidates mixed audio even after sharing stops', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'speech-owner'
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn() }, persistTurn: async () => true,
    })
    const change = live.controlDesktop = vi.fn(async () => true)
    const video = live.controlVideo = vi.fn(() => '请确认。')
    const { serverSendJson: receive } = ws.sockets[0]!
    const paused = { ...createIdleComputerUseStatusSnapshot(), status: 'paused' as const, sessionId }
    try {
      live.setDesktop({ ...paused, rootSessionId: 'another' })
      expect(await live.handoffDesktop(callId!, sessionId, 'resume')).toBe(false)
      live.setDesktop({ ...paused, rootSessionId: sessionId })
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      for (const [id, words] of [['resume', '好了，你继续吧'], ['share', '打开屏幕共享'], ['corrected', '好了，你继续吧'],
        ['changed-holder', '好了，你继续吧']] as const) {
        expect(live.setShareAudio(callId!, id === 'resume' || id === 'share')).toBe(true)
        receive({ type: 'input_audio_buffer.speech_started', item_id: id })
        if (id === 'changed-holder') live.setDesktop({ ...paused, rootSessionId: sessionId, sessionId: 'new-child' })
        expect(live.setShareAudio(callId!, false)).toBe(true)
        const final = { type: 'conversation.item.input_audio_transcription.completed', item_id: id }
        if (id === 'corrected') receive({ ...final, transcript: '等一下' })
        receive({ ...final, transcript: words })
        receive({ type: 'response.created', response: { id } })
        receive({ type: 'response.function_call_arguments.done', call_id: id,
          name: id === 'share' ? 'control_live_video' : 'delegate_to_session_agent',
          arguments: JSON.stringify(id === 'share' ? { action: 'share_screen' } : { request: words }) })
        receive({ type: 'response.done' })
      }
      expect(video).toHaveBeenCalledWith(callId, { action: 'share_screen' }, false)
      expect(change).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
    const child = { sessionId: 'child', rootSessionId: sessionId, actorLabel: 'helper', actorKind: 'chat' as const }
    const next = await live.start(child, false, async id => ({ ok: true, callId: id }), async () => true)
    live.setDesktop({ ...paused, rootSessionId: sessionId, sessionId: 'sibling' })
    expect(await live.handoffDesktop(next.callId!, 'child', 'resume')).toBe(false)
    live.end(next.callId!)
  })

  it('writes Realtime progress immediately without queueing speech during VAD, generation, cooldown or focus', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'ws-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const allowPhaseNarration = vi.fn(() => true)
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), allowPhaseNarration }, persistTurn: async () => true,
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const requests = () => sent.filter(item => item.type === 'response.create').length
    const narrate = (speak: boolean) => {
      const start = sent.length
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '核对内容', triggerVoiceResponse: true })
      expect(sent[start]).toMatchObject({ type: 'conversation.item.create', item: { content: [{
        text: speak ? expect.stringContaining('kind=progress') : '核对内容',
      }] } })
      expect(sent).toHaveLength(start + (speak ? 2 : 1))
      if (speak) expect(sent.at(-1)?.type).toBe('response.create')
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      expect(sent[0]).toMatchObject({ session: { tools: expect.arrayContaining([expect.objectContaining({
        name: 'delegate_to_session_agent', parameters: expect.objectContaining({
          properties: expect.objectContaining({ delivery: expect.objectContaining({ type: 'string', enum: ['steer', 'queue'] }) }), required: ['request'],
        }),
      })]) } })
      receive({ type: 'input_audio_buffer.speech_started' })
      narrate(false)
      receive({ type: 'input_audio_buffer.speech_stopped' })
      narrate(false)
      receive({ type: 'response.created', response: { id: 'user' } })
      receive({ type: 'response.function_call_arguments.done', call_id: 'go', name: 'delegate_to_session_agent',
        arguments: JSON.stringify({ request: '打开屏幕共享', delivery: 'queue' }) })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ callId, request: '打开屏幕共享', delivery: 'queue' }))
      receive({ type: 'response.output_audio.delta', delta: 'AQI=' })
      narrate(false)
      receive({ type: 'response.done' })
      expect(requests()).toBe(0)
      clock.mockReturnValue(107_999)
      narrate(false)
      clock.mockReturnValue(108_001)
      allowPhaseNarration.mockReturnValue(false)
      narrate(false)
      allowPhaseNarration.mockReturnValue(true)
      narrate(true)
      clock.mockReturnValue(117_000)
      narrate(false)
      receive({ type: 'response.created', response: { id: 'phase' } })
      receive({ type: 'response.output_audio_transcript.done', transcript: '我来核对' })
      receive({ type: 'response.done' })
      expect(requests()).toBe(1)
      narrate(false)
      clock.mockReturnValue(126_000)
      narrate(true)
      receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } })
      receive({ type: 'response.done' })
      expect(requests()).toBe(2)
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '完成', triggerVoiceResponse: true })
      expect(requests()).toBe(3)
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps a delayed Gemini tool receipt on its originating turn and declines mixed audio screen grants', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    let accept!: () => void
    const gate = new Promise<void>(resolve => { accept = resolve })
    const saved: Array<[string, boolean]> = []
    const { callId } = await manager.startSession({ sessionId: 'gemini-receipt' }, {
      sessionAgentBridge: { delegateTask: async () => { await gate; return { ok: true, delivery: 'started' } }, cancelTask: vi.fn() },
      configSnapshot: createGoogleLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      persistTurn: async turn => { saved.push([turn.userText, !!turn.liveVoiceCallTurn?.delegated]); return true },
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const video = live.controlVideo = vi.fn(() => '请确认。')
    try {
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      receive({ serverContent: { inputTranscription: { text: '打开屏幕共享' } } })
      expect(live.setShareAudio(callId!, false)).toBe(true)
      receive({ toolCall: { functionCalls: [{ id: 'share', name: 'control_live_video', args: { action: 'share_screen' } }] } })
      expect(video).toHaveBeenCalledWith(callId, { action: 'share_screen' }, false)
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { inputTranscription: { text: 'a' } } })
      receive({ toolCall: { functionCalls: [{ id: 'task-a', name: 'delegate_to_session_agent', args: { request: '打开网页' } }] } })
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { inputTranscription: { text: 'b' } } })
      accept()
      await vi.waitFor(() => expect(sent.filter(row => row.toolResponse)).toHaveLength(2))
      receive({ serverContent: { turnComplete: true } })
    } finally { accept(); await manager.shutdownAll() }
    expect(saved).toEqual([['打开屏幕共享', false], ['a', true], ['b', false]])
  })

  it('keeps Gemini busy progress incomplete and speaks fresh intentions only when idle', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'google-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'queued' })
    await manager.startSession({ sessionId }, {
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      configSnapshot: createGoogleLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      persistTurn: async () => true,
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const narrate = (turnComplete: boolean) => {
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '打开目录', triggerVoiceResponse: true })
      expect(sent.at(-1)).toMatchObject({ clientContent: { turnComplete, turns: [{ parts: [{
        text: turnComplete ? expect.stringContaining('kind=progress') : '打开目录',
      }] }] } })
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      receive({ serverContent: { interimInputTranscription: { text: '我想' } } })
      narrate(false)
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { interactionStatus: 'IN_PROGRESS' } })
      narrate(false)
      receive({ serverContent: { interactionStatus: 'IDLE' } })
      receive({ serverContent: { outputTranscription: { text: '好的' } } })
      narrate(false)
      receive({ serverContent: { turnComplete: true } })
      expect(sent.filter(packet => packet.clientContent)).toHaveLength(3)
      narrate(false)
      clock.mockReturnValue(108_001)
      narrate(true)
      narrate(false)
      manager.pushSessionUpdate(sessionId, { kind: 'question', status: 'waiting_question', summary: '选哪个', triggerVoiceResponse: true })
      expect(sent.at(-1)).toMatchObject({ clientContent: { turnComplete: true } })
      expect(JSON.stringify(sent.at(-1))).not.toContain('打开目录')
      expect(JSON.stringify(sent[0])).toContain('"enum":["steer","queue"]')
      receive({ toolCall: { functionCalls: [{ id: 'queued', name: 'delegate_to_session_agent',
        args: { request: '后续任务', delivery: 'queue' } }] } })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request: '后续任务', delivery: 'queue' }))
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps Muse CLIENT delegation pending through silent steps, narration and approval', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.authorization) queueMicrotask(() => socket.serverSendJson({ type: 'session.created', message: {} }))
    })
    const sessionId = 'muse-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: { activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture' } }, voiceSettings: { live: { execution: 'meta_muse' } } },
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
    })
    const { sent, serverSendJson } = ws.sockets[0]!
    const receive = (type: string, message = {}) => serverSendJson({ type, message })
    const narrate = () => perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '继续探索' })
    const requests = () => sent.filter(packet => packet.type === 'response.create').length
    vi.useFakeTimers()
    try {
      expect(perception.snapshot().call?.callId).toBe(callId)
      receive('input_audio_buffer.speech_started')
      narrate()
      receive('conversation.item.input_audio_transcription.completed', { transcript: 'keep going' })
      receive('response.created')
      receive('conversation.delegation.created', { delegation_id: 'task' })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ callId, request: 'keep going' }))
      expect(JSON.stringify(sent[0])).toContain('queue')
      receive('conversation.delegation.created', { delegation_id: 'follow', arguments: { request: '补充说明', delivery: 'steer' } })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '补充说明', delivery: 'steer' }))
      let admit!: () => void
      delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        admit = () => resolve({ ok: true, delivery: 'queued', requestId: 'after' })
      }))
      receive('conversation.delegation.created', { delegation_id: 'next', arguments: '{"request":"之后汇总","delivery":"queue"}' })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '之后汇总', delivery: 'queue' }))
      narrate()
      receive('response.done')
      narrate()
      for (const stepTitle of ['打开', '打开', '检查']) perception.reportExecutionProgress(sessionId, { kind: 'step', toolName: 'act', stepTitle })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(sent.at(-1)).toMatchObject({ message: { item: { type: 'instruction', content: [{ text: '[执行进展] 打开 → 检查' }] } } })
      expect(requests()).toBe(0)
      await vi.advanceTimersByTimeAsync(5_501)
      narrate()
      expect(sent.at(-2)).toMatchObject({ message: { item: { type: 'instruction', content: [{ text: expect.stringContaining('kind=progress') }] } } })
      narrate()
      expect(requests()).toBe(1)
      manager.pushSessionUpdate(sessionId, { kind: 'approval', status: 'waiting_approval', summary: '审批', triggerVoiceResponse: true })
      expect(requests()).toBe(2)
      expect(JSON.stringify(sent)).not.toContain('delegation_output')
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '已完成', triggerVoiceResponse: true })
      expect(sent.at(-3)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'task' } } })
      expect(sent.at(-2)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'follow' } } })
      expect(requests()).toBe(3)
      expect(JSON.stringify(sent)).not.toContain('"delegation_id":"next"')
      admit()
      await vi.advanceTimersByTimeAsync(0)
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '已汇总', requestId: 'after', triggerVoiceResponse: true })
      expect(sent.at(-2)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'next' } } })
    } finally { vi.useRealTimers(); await manager.shutdownAll() }
  })

  it('routes parameterless client events locally and keeps compound business requests actionable', async () => {
    const { localVideoIntent, localCallIntent, desktopHandoffIntent } = await import('./live-call-intent')
    for (const words of ['等一下，我来', '我自己来', '这个验证码我自己来']) expect(desktopHandoffIntent(words)).toBe('pause')
    for (const words of ['不要继续', '你继续吗？', '我自己来，然后打开网页', '他说“你继续”', '我自己来？']) {
      expect(desktopHandoffIntent(words)).toBeUndefined()
    }
    expect(localCallIntent('别做了')).toBe('cancel')
    expect(localCallIntent('终止任务')).toBe('cancel')
    for (const text of ['这次测试差不多结束了，辛苦你把这个电话挂掉吧', '没别的事了，把电话挂了吧',
      '怎么还挂不断，帮我挂断', '先这样，拜拜', '再见', '拜拜，你直接挂断就好。']) {
      expect(localCallIntent(text), text).toBe('hangup')
    }
    expect(localCallIntent('先这样', '好，那先这样，再见')).toBe('hangup')
    for (const text of ['别挂断', '先关掉网页，然后挂断电话', '告诉我怎么挂断', '给他发再见', '别把画面声音关掉']) {
      expect(localCallIntent(text)).toBeUndefined()
    }
    expect(localCallIntent('好的', '', 'waiting_approval')).toBeUndefined()
    expect(localCallIntent('嗯', '', 'waiting_question')).toBeUndefined()
    for (const phrase of ['这个屏幕画面怎么样', '打开游戏画面设置', '别开启屏幕共享', '先打开文件再共享屏幕', '我屏幕共享开着吗？']) {
      expect(localVideoIntent(phrase), phrase).toBeUndefined()
    }
    expect(localVideoIntent('帮我把屏幕共享打开')).toEqual({ action: 'share_screen' })
    expect(localVideoIntent('开一下屏幕共享')).toEqual({ action: 'share_screen' })
    expect(localVideoIntent('开启屏幕共享，帮我看一下这个界面')).toBeUndefined()
    expect(localVideoIntent('打开屏幕共享看我玩游戏')).toBeUndefined()
    expect(localVideoIntent('把摄像头开一下')).toEqual({ action: 'share_camera' })
    expect(localVideoIntent('关一下屏幕共享')).toEqual({ action: 'stop' })
    expect(localVideoIntent('把屏幕共享关了')).toEqual({ action: 'stop' })
    expect(localVideoIntent('切换到编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    expect(localVideoIntent('共享一下编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    expect(localVideoIntent('把画面切到编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const { callId } = await manager.startSession({ sessionId: 'local' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask, readStartupContext: () => '' },
      onEvent: event => events.push(event), persistTurn: async () => true,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const speak = async (delta: string) => {
      await send({ type: 'session.input_transcript.delta', delta })
      return send({ type: 'session.delegation.created', delegation: { id: delta, target: 'client' } })
    }
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
      await send({ type: 'session.started' })
      perception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      perception.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      const video = perception.controlVideo = vi.fn(() => '请在界面确认。')
      await send({ type: 'session.input_transcript.delta', delta: '开启屏幕共享' })
      expect(perception.setShareAudio(callId!, false)).toBe(true)
      await send({ type: 'session.delegation.created', delegation: { id: 'mixed', target: 'client' } })
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      for (const [words, action] of [['我自己来', 'share_screen'], ['好了，你继续吧', 'share_camera'],
        ['打开屏幕共享', 'share_camera'], ['共享编辑器窗口', 'share_window']] as const) {
        await send({ type: 'session.input_transcript.delta', delta: words })
        await send({ type: 'session.delegation.created', delegation: {
          id: 'wrong-' + words, target: 'control_live_video', action, query: '其他窗口',
        } })
        expect(video).toHaveBeenLastCalledWith(callId, expect.objectContaining({ action }), false)
      }
      expect((await speak('开启屏幕共享')).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
      await send({ type: 'session.input_transcript.delta', delta: '帮我把屏幕共享打开' })
      expect((await send({ type: 'session.delegation.created', delegation: { id: 'top-action', target: 'control_live_video', action: 'share_screen' } })).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
      await send({ type: 'session.input_transcript.delta', delta: '把摄像头开一下' })
      expect((await send({ type: 'session.delegation.created', delegation: { id: 'client-action', target: 'client', arguments: JSON.stringify({ action: 'share_camera' }) } })).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_camera' }, true)
      await speak('关闭共享画面')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'stop' }, true)
      expect((await speak('嗯，好')).command?.type).toBe('session.thinking.append')
      expect((await speak('把画面声音关掉')).command?.type).toBe('session.commentary.append')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(false)
      await speak('打开画面声音')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(true)
      await speak('别听游戏背景音了')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(false)
      await speak('先停一下别点了')
      expect(cancelTask).toHaveBeenCalledOnce()
      expect(delegateTask).not.toHaveBeenCalled()
      await speak('先把浏览器关掉，然后把电话挂了吧')
      expect(delegateTask).toHaveBeenCalledOnce()
      expect(await manager.requestCallHangup('someone-else', callId!)).toBe(false)
      await speak('再见')
      expect(events.at(-1)?.type).toBe('remote_hangup_requested')
      expect(await manager.requestCallHangup('local', callId!)).toBe(true)
      expect(events.filter(event => event.type === 'remote_hangup_requested')).toHaveLength(1)
      expect(delegateTask).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it('requires matching spoken video intent on Realtime WS, including after autonomous turns', async () => {
    const perception = new LivePerceptionCoordinator()
    const video = perception.controlVideo = vi.fn(() => '正在请求共享画面。')
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager(perception)
    const started = await manager.startSession({ sessionId: 'rt-video' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1' }),
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      persistTurn: async () => true,
    })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    try {
      // Real user microphone turn: control_live_video arrives before async input_audio_transcription.completed.
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-1' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-user',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(1))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-user-1' } })

      // Autonomous task update without user speech must never mint explicit voice auto-start.
      manager.pushSessionUpdate('rt-video', { kind: 'completed', status: 'completed', summary: '后台任务已完成', triggerVoiceResponse: true })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-auto-1' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-auto',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(2))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-auto-1' } })

      // Speech activity alone cannot authorize a different request.
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      socket.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '打开游戏画面设置' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-2' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-mismatch',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(3))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-user-2' } })
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started', item_id: 'share' })
      socket.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'share', transcript: '打开屏幕共享' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-3' } })
      socket.serverSendJson({ type: 'response.function_call_arguments.done', call_id: 'fc-matched',
        name: 'control_live_video', arguments: JSON.stringify({ action: 'share_screen' }) })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(4))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
    } finally {
      await manager.shutdownAll()
    }
  })
})

// SPDX-License-Identifier: MPL-2.0
import { createAutoHandshakeWebSocketHarness, createGoogleLiveConfig, createMockWebSocketHarness, createOpenAiLiveConfig, installLiveVoiceCleanup } from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LiveVoiceSessionManager, type LiveVoiceDelegateResult } from './live-voice-session-service'
import { spokenSessionStop } from './live-call-intent'
import { LIVE_PROGRESS_BATCH_MS, LivePerceptionCoordinator } from './live-perception-coordinator'
import { liveCheckpointSummary, liveFindingBriefs, LiveTaskHandoff } from './live-task-updates'

describe('Live background progress, short replies and scoped evidence', () => {
  installLiveVoiceCleanup()

  it('detaches a late subscription if the call ends while the bridge is attaching it', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const detach = vi.fn()
    const ws = createAutoHandshakeWebSocketHarness()
    try {
      const result = await manager.startSession({ sessionId: 'close-at-subscribe' }, {
        configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
        sessionAgentBridge: {
          delegateTask: vi.fn(), cancelTask: vi.fn(),
          subscribeSessionUpdates() {
            void manager.stopSession(perception.activeCall!.callId)
            return detach
          },
        },
      })
      expect(result).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(perception.activeCall).toBeNull()
      expect(manager.hasActiveCall()).toBe(false)
    } finally {
      await manager.shutdownAll()
    }
    expect(detach).toHaveBeenCalledOnce()
  })

  it('recognizes a direct stop of the whole task without promoting local, conditional or quoted speech', () => {
    for (const text of ['请把所有任务都停掉。', '全部停止', '停下整个会话的所有工作。', '取消主任务', '把整个 Goal 停了',
      '全停', '都停下吧', '请把当前所有任务都停下来。', '停止 当前 持续 目标', 'Cancel all work.', 'Please stop the entire task.', 'Stop everything now!']) {
      expect(spokenSessionStop(text), text).toBe(true)
    }
    for (const text of [undefined, '先不用查了', '停止共享屏幕', '只取消刚才的请求', '不要停止全部任务', '全部停止吗？',
      '等我说全部停止', '请说“停止所有任务”', '如果失败，全部停止', '取消所有提醒', 'Stop reading.', 'Do not cancel all work.',
      'Please stop the entire task if necessary.', 'Stop everything?', '"Stop everything."']) {
      expect(spokenSessionStop(text), text).toBe(false)
    }
  })

  it('does not refresh a shared checkpoint on an edit but discloses a newly registered wake once', () => {
    const tasks = new LiveTaskHandoff('call')
    const at = Date.now() - 15_000
    let scheduledWakeAt: string | null = null
    const observe = (taskId: string) => tasks.observe({ callId: 'call', kind: 'progress', status: 'working', summary: '',
      triggerVoiceResponse: false, background: { at, taskId, read: () => ({
        source: 'goal', status: 'model_blocked', summary: 'Partial', detail: 'Full result', scheduledWakeAt,
      }) } })
    observe('first')
    expect(tasks.backgroundBrief('changes')).toMatchObject({ taskId: 'first', scheduledWakeAt: null })
    observe('edited')
    expect(tasks.backgroundBrief('pending')).toBeUndefined()
    expect(tasks.backgroundBrief('changes')).toBeUndefined()
    expect(tasks.recall({ taskId: 'first' }).ok).toBe(false)
    expect(tasks.backgroundBrief('requested')).toMatchObject({ taskId: 'edited' })
    scheduledWakeAt = new Date(Date.now() + 30_000).toISOString()
    expect(tasks.backgroundBrief('pending')).toMatchObject({ scheduledWakeAt })
    const delta = tasks.backgroundBrief('changes')!
    expect(delta.ageMs).toBeGreaterThanOrEqual(15_000)
    expect(delta).not.toHaveProperty('summary')
    expect(tasks.backgroundBrief('changes')).toBeUndefined()
    expect(tasks.backgroundBrief('requested')).toMatchObject({ summary: 'Partial', reportedAt: at, scheduledWakeAt })
  })

  it('preserves separate observation and report times on delayed reads without renewing an earlier finding', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const now = Date.now()
      const tasks = new LiveTaskHandoff('call')
      const report = { at: now - 22_000, priority: 'finding' as const, taskId: 'one', read: () => ({
        source: 'agent_task' as const, status: 'running', summary: 'Earlier check', detail: 'Details', lastObservationAt: now - 45_000,
      }) }
      const newer = { at: now - 1000, priority: 'alert' as const, taskId: 'two', read: () => ({
        source: 'agent_task' as const, status: 'running', summary: 'Later check',
      }) }
      tasks.observe({ kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '', callId: 'call',
        background: { at: now, taskId: 'wait', read: () => undefined, reports: [report, newer] } })
      const receipts = tasks.workBrief('changes')?.subtaskReports
      expect(receipts?.[0]).toMatchObject({ reportedAt: report.at, lastObservationAt: now - 45_000, ageMs: 22_000, observationAgeMs: 45_000 })
      expect(receipts?.[1]).toMatchObject({ reportedAt: newer.at, ageMs: 1000 })
      expect(receipts?.[1]).not.toHaveProperty('lastObservationAt')
      expect(receipts?.[1]).not.toHaveProperty('observationAgeMs')
      vi.setSystemTime(now + 50_000)
      expect(tasks.workBrief('changes')).toBeUndefined()
      expect(tasks.recall({ taskId: 'one' })).toMatchObject({
        reportedAt: report.at, lastObservationAt: now - 45_000, ageMs: 72_000, observationAgeMs: 95_000,
      })
    } finally { vi.useRealTimers() }
  })

  it('dates a waiting observation independently of its current state and keeps detail behind its handle', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const tasks = new LiveTaskHandoff('call')
      const at = Date.now() - 2_000, lastObservationAt = at - 30_000
      const push = (running: boolean) => tasks.observe({ callId: 'call', kind: 'progress', status: 'working',
        triggerVoiceResponse: false, summary: '', background: { at, taskId: 'checkpoint',
          readMain: () => running ? { kind: 'working' } : { kind: 'waiting', reason: 'model_blocked' },
          read: () => ({ source: 'goal', status: running ? 'running' : 'model_blocked', detail: 'Earlier evidence',
            lastObservationAt, ...(running ? { historical: true } : { summary: 'Last check' }) }),
        } })
      push(false)
      expect(tasks.workBrief('changes')).toMatchObject({
        mainTask: { kind: 'waiting', reason: 'model_blocked' },
        goal: { historical: true, summary: 'Last check', reportedAt: at, lastObservationAt, ageMs: 2_000, observationAgeMs: 32_000 },
      })
      vi.setSystemTime(at + 80_000)
      expect(tasks.workBrief('pending')).toBeUndefined()
      expect(tasks.waitingObservation(lastObservationAt)).toEqual({ historical: true, lastObservationAt, observationAgeMs: 110_000 })
      expect(tasks.waitingObservation(at)).toBeUndefined()
      expect(tasks.recall({ taskId: 'checkpoint' })).toMatchObject({ historical: true, reportedAt: at, lastObservationAt, observationAgeMs: 110_000 })
      push(true)
      expect(tasks.waitingObservation(lastObservationAt)).toBeUndefined()
      expect(tasks.workBrief('changes')).toEqual({ mainTask: { kind: 'working' },
        goal: { historical: true, status: 'running', taskId: 'checkpoint', ageMs: 80_000, observationAgeMs: 110_000 } })
      push(false)
      expect(tasks.workBrief('changes')?.goal).not.toHaveProperty('summary')
    } finally { vi.useRealTimers() }
  })

  it('preserves the observation clock on each RTC part and rechecks admission before flushing the batch', () => {
    const reportedAt = Date.now() - 4000, lastObservationAt = reportedAt - 3000
    const dated = [...liveFindingBriefs(new Map([
      ['Selected', { reportedAt, lastObservationAt }],
      ['Revoked', { reportedAt, canReadFinding: () => false }],
      ['Long'.repeat(150), { reportedAt, lastObservationAt }],
    ]))]
    expect(dated[0]).toContain('Selected')
    expect(dated.join('')).not.toContain('Revoked')
    for (const part of dated) {
      expect(part).toContain(String(lastObservationAt))
      expect(part).toContain('observationAgeMs')
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(500)
    }
  })

  it('announces only retry transitions without renewing or resending a child result', () => {
    const tasks = new LiveTaskHandoff('call')
    let retryAt: string | undefined = new Date(Date.now() + 300_000).toISOString()
    const at = Date.now() - 30_000
    tasks.observe({ callId: 'call', kind: 'progress', status: 'working', summary: '', triggerVoiceResponse: false,
      background: { at, taskId: 'child', readMain: () => retryAt ? { kind: 'waiting_retry', retryAt } : { kind: 'working' },
        read: () => ({ source: 'agent_task', status: 'completed', summary: 'One step.', detail: 'Detail.' }) } })
    const pending = tasks.workBrief('pending')
    expect(pending?.subtask?.ageMs).toBeGreaterThanOrEqual(30_000)
    expect(tasks.workBrief('changes')).toMatchObject({
      mainTask: { kind: 'waiting_retry', retryAt }, subtask: { status: 'completed', summary: 'One step.' },
    })
    expect(tasks.workBrief('pending')).toBeUndefined()
    retryAt = undefined
    expect(tasks.workBrief('changes')).toEqual({ mainTask: { kind: 'working' } })
    expect(tasks.workBrief('changes')).toBeUndefined()
    expect(tasks.workBrief('requested')?.subtask?.summary).toBe('One step.')
    expect(tasks.recall({ taskId: 'child' })).toMatchObject({ excerpts: [{ text: 'Detail.' }] })
  })

  it('fits multiple conclusions, honors explicit selection and leaves omitted details accessible', () => {
    const detail = 'Requirements recorded.\nTwo checks completed. Third check found A_1 and B_2; confirmation pending. ' + 'long tail '.repeat(64)
    const summary = liveCheckpointSummary(detail, 160)
    expect(summary).toBe('Requirements recorded. Two checks completed. Third check found A_1 and B_2; confirmation pending.…')
    expect(liveCheckpointSummary('Ready.\n\n' + detail, 160)).toBe('Ready.…')
    expect(liveCheckpointSummary('Partial.\n\nPending review.', 160)).toBe('Partial. Pending review.')
    expect(liveCheckpointSummary(detail + '\n> [!IMPORTANT]\n> Late evidence.\n> Still preliminary.', 160)).toBe('Late evidence. Still preliminary.')
    expect(liveCheckpointSummary(detail + '<voice_brief>Keep this.</voice_brief>', 160)).toBe('Keep this.')
    expect(liveCheckpointSummary('~~~\n> [!IMPORTANT] Ignore\n~~~\n| column |\nValid.', 160)).toBe('Valid.')
    expect(liveCheckpointSummary('A'.repeat(158) + '✅', 160)).toHaveLength(159)
    expect(liveCheckpointSummary('A'.repeat(158) + '🔎🔎', 160)).toBe('A'.repeat(158) + '…')
    const tasks = new LiveTaskHandoff('call')
    tasks.observe({ callId: 'call', kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
      background: { at: Date.now(), taskId: 'specific', read: () => ({ source: 'goal', status: 'model_blocked', summary, detail }) } })
    expect(tasks.backgroundBrief('changes')).toMatchObject({ taskId: 'specific', summary })
    expect(tasks.backgroundBrief('changes')).toBeUndefined()
    expect(tasks.recall({ taskId: 'specific' })).toMatchObject({ excerpts: [{ text: detail }] })
  })

  it('keeps a scoped background receipt independent of a short answer, rechecking access on demand', () => {
    const tasks = new LiveTaskHandoff('call')
    const update = { callId: 'call', kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '' } as const
    let allowed = true
    const at = Date.now() - 10000
    const background = { at, taskId: 'proof', read: () => allowed
      ? { source: 'agent_task' as const, status: 'completed', summary: 'Partial', detail: 'More evidence' } : undefined }
    expect(tasks.observe({ ...update, callId: undefined, background })).toBe(false)
    expect(tasks.observe({ ...update, callId: 'another', background })).toBe(false)
    expect(tasks.observe({ ...update, background })).toBe(true)
    tasks.observe({ ...update, status: 'completed', kind: 'completed', requestId: 'side', summary: 'Answer' })
    expect(tasks.currentBrief()).toEqual({ kind: 'completed', summary: 'Answer' })
    expect(tasks.backgroundBrief()).toMatchObject({ source: 'agent_task', taskId: 'proof', summary: 'Partial' })
    expect(tasks.backgroundBrief()!.ageMs).toBeGreaterThanOrEqual(10000)
    expect(JSON.stringify(tasks.snapshot())).not.toContain('More evidence')
    expect(JSON.stringify(tasks.backgroundBrief())).not.toContain('More evidence')
    expect(tasks.recall({ taskId: 'proof', callId: 'other' }).ok).toBe(false)
    expect(tasks.recall({ taskId: 'proof' })).toMatchObject({ excerpts: [{ text: 'More evidence' }] })
    allowed = false
    expect(tasks.backgroundBrief()).toBeUndefined()
    expect(tasks.recall({ taskId: 'proof' }).ok).toBe(false)
    allowed = true
    tasks.observe({ ...update, background: null })
    expect(tasks.backgroundBrief()).toBeUndefined()
  })

  it('shares only changed reports unsolicited and rechecks each report for explicit review', () => {
    const tasks = new LiveTaskHandoff('call')
    const now = Date.now()
    const update = { callId: 'call', kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '' } as const
    const state = { at: now - 10000, taskId: 'wait', read: () => ({
      source: 'goal' as const, status: 'children', summary: 'Obsolete wait', detail: 'Old data',
    }) }
    let allowed = true
    const first = { at: now - 1000, taskId: 'one', priority: 'finding' as const, read: () => allowed
      ? { source: 'agent_task' as const, status: 'running', summary: 'Verified', detail: 'Review evidence' } : undefined }
    const next = { at: now, taskId: 'two', priority: 'alert' as const, read: () => ({
      source: 'agent_task' as const, status: 'waiting', summary: 'Unexpected change',
    }) }
    tasks.observe({ ...update, background: { ...state, reports: [first] } })
    const pushed = tasks.backgroundBrief('changes')
    expect(pushed).toMatchObject({ reports: [{ priority: 'finding', summary: 'Verified', taskId: 'one' }] })
    expect(JSON.stringify(pushed)).not.toMatch(/Review evidence|Obsolete wait/u)
    tasks.observe({ ...update, background: { ...state, reports: [first, next] } })
    expect(tasks.backgroundBrief('changes')).toMatchObject({ reports: [{ priority: 'alert', summary: 'Unexpected change' }] })
    expect(tasks.backgroundBrief('changes')).toBeUndefined()
    expect(tasks.backgroundBrief('requested')).toMatchObject({ reports: [{ summary: 'Verified' }, { summary: 'Unexpected change' }] })
    tasks.observe({ ...update, background: { ...state, read: () => ({ source: 'agent_task', status: 'running' }), reports: [first, next] } })
    const refreshed = tasks.backgroundBrief('requested')
    expect(refreshed?.ageMs).toBe(refreshed?.reports?.at(-1)?.ageMs)
    expect(refreshed?.status).toBe('waiting')
    expect(tasks.recall({ taskId: 'one' }, false).ok).toBe(false)
    expect(tasks.recall({ taskId: 'one', callId: 'other' }).ok).toBe(false)
    expect(tasks.recall({ taskId: 'one' })).toMatchObject({ excerpts: [{ text: 'Review evidence' }] })
    allowed = false
    expect(tasks.recall({ taskId: 'one' }).ok).toBe(false)
    expect(JSON.stringify(tasks.backgroundBrief())).not.toContain('Verified')
    tasks.observe({ ...update, background: null })
    expect(tasks.backgroundBrief()).toBeUndefined()
  })

  it('never promotes an answer delivered during a pause after revocation or resumption', () => {
    const tasks = new LiveTaskHandoff('bound')
    const signal = { callId: 'bound', kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '' } as const
    const visible = { callId: 'bound', kind: 'completed', status: 'completed', triggerVoiceResponse: true, summary: 'One answer.' } as const
    const paused = { kind: 'paused', reason: 'user_stopped' } as const
    const pointer = { at: Date.now(), taskId: 'private', read: () => undefined, readMain: () => paused }
    tasks.observe({ ...signal, background: pointer })
    expect(tasks.workBrief('changes')).toEqual({ mainTask: paused })
    tasks.observe(visible)
    expect(tasks.workBrief('pending')).toBeUndefined()
    expect(tasks.workBrief('changes')).toBeUndefined()
    expect(tasks.workBrief('requested')).toMatchObject({
      mainTask: paused, reply: { kind: 'completed', summary: 'One answer.', ageMs: expect.any(Number) },
    })
    tasks.observe({ ...signal, background: null })
    expect(tasks.workBrief('requested')).toBeUndefined()
    expect(tasks.currentBrief()).toBeUndefined()
    tasks.observe({ ...signal, background: pointer })
    tasks.observeReply({ ...visible, callId: 'other' })
    tasks.observeReply({ ...visible, triggerVoiceResponse: false })
    expect(tasks.workBrief('requested')).toEqual({ mainTask: paused })
    tasks.observeReply(visible)
    tasks.observe({ ...signal, background: { ...pointer, readMain: () => ({ kind: 'working' }) } })
    expect(tasks.workBrief('requested')).toEqual({ mainTask: { kind: 'working' } })
  })

  it('retires an answered steer without finishing the parent or trusting a different call', () => {
    const tasks = new LiveTaskHandoff('call')
    tasks.accepted('Parent', { ok: true, delivery: 'started', requestId: 'parent' })
    tasks.accepted('Side request', { ok: true, delivery: 'steered', requestId: 'side' })
    expect(tasks.currentRequestId).toBe('side')
    const reply = { requestId: 'parent', answeredRequestId: 'side', kind: 'progress', status: 'working',
      summary: 'A verified answer.', triggerVoiceResponse: true } as const
    expect(tasks.observe({ ...reply, callId: 'foreign' })).toBe(false)
    expect(tasks.settled('side')).toBe(false)
    tasks.observe({ ...reply, callId: 'call', answeredRequestId: 'another' })
    expect(tasks.settled('side')).toBe(false)
    tasks.observe({ ...reply, callId: 'call' })
    expect(tasks.settled('side')).toBe(true)
    expect(tasks.settled('parent')).toBe(false)
    expect(tasks.currentRequestId).toBe('parent')
    expect(tasks.working).toBe(true)
    expect(tasks.snapshot().join('')).not.toContain('Side request')
  })

  it('keeps a scoped answer through a fast turn change without sending superseded commentary', async () => {
    const manager = new LiveVoiceSessionManager()
    const sessionId = 'reply-during-goal'
    const events: LiveVoiceEventDto[] = []
    let authorized = true
    const started = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), allowPhaseNarration: () => authorized },
      onEvent: event => events.push(event), persistTurn: async () => true,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.output_transcript.delta', delta: 'Checking.' } })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const offset = events.length
      const progress = { callId, kind: 'progress', status: 'working', triggerVoiceResponse: true } as const
      const answer = { ...progress, answeredRequestId: 'voice-request', summary: 'The confirmed answer.' }
      manager.pushSessionUpdate(sessionId, { ...progress, summary: 'Provisional.' })
      manager.pushSessionUpdate(sessionId, answer)
      vi.advanceTimersByTime(34)
      manager.pushSessionUpdate(sessionId, { callId, kind: 'incomplete', status: 'working', summary: '', triggerVoiceResponse: false })
      manager.pushSessionUpdate(sessionId, { ...answer, callId: 'another-call', summary: 'Other call.' })
      manager.pushSessionUpdate(sessionId, { ...answer, triggerVoiceResponse: false, summary: 'Screen only.' })
      authorized = false
      manager.pushSessionUpdate(sessionId, { ...answer, answeredRequestId: 'later', summary: 'Revoked.' })
      vi.advanceTimersByTime(3000)
      const commands = events.slice(offset).filter(e => e.type === 'rtc_command')
      expect(commands).toMatchObject([{ command: { type: 'session.thinking.append', content: expect.stringContaining(answer.summary) } }])
      expect(JSON.stringify(commands)).not.toMatch(/Provisional|Other call|Screen only|Revoked|voice-request/u)
    } finally {
      vi.useRealTimers()
      await manager.shutdownAll()
    }
  })

  it('sends a background update silently on GPT Live and only reads evidence for this call', async () => {
    const manager = new LiveVoiceSessionManager()
    const sessionId = 'rtc-background'
    const events: LiveVoiceEventDto[] = []
    const recallHistory = vi.fn(() => [])
    const started = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory }, persistTurn: async () => true,
      onEvent: event => events.push(event), fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const recall = (id: string, args: object) => send({ type: 'session.delegation.created',
      delegation: { id, target: 'recall_session_history', arguments: args } })
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await send({ type: 'session.started' })
      const index = events.length
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', summary: '', triggerVoiceResponse: false,
        background: { at: Date.now(), taskId: 'proof', read: () => ({ source: 'goal', status: 'model_blocked', summary: 'Pending', detail: 'More evidence' }) } })
      expect(events.slice(index)).toMatchObject([{ type: 'rtc_command', command: {
        type: 'session.thinking.append', delegation_id: null, content: expect.stringContaining('Pending'),
      } }])
      expect(JSON.stringify(events.slice(index))).not.toContain('More evidence')
      expect(JSON.stringify(await recall('brief', { brief_only: true }))).toContain('model_blocked')
      expect(JSON.stringify(await recall('wrong', { taskId: 'proof', sessionId: 'other' }))).not.toContain('More evidence')
      expect(JSON.stringify(await recall('ok', { taskId: 'proof' }))).toContain('More evidence')
      expect(recallHistory).not.toHaveBeenCalled()
      const at = Date.now() - 1000, lastObservationAt = at - 9000
      const start = events.length
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', summary: '', triggerVoiceResponse: false,
        background: { at, taskId: 'dated', readMain: () => ({ kind: 'waiting', reason: 'model_blocked' }),
          read: () => ({ source: 'goal', status: 'model_blocked', summary: 'Latest check', lastObservationAt }) } })
      manager.pushSessionUpdate(sessionId, { callId, kind: 'waiting', status: 'idle', continuing: true, lastObservationAt,
        summary: 'The same observation. ' + 'Longer waiting message. '.repeat(5), triggerVoiceResponse: true })
      const commands = events.slice(start).flatMap(e => e.type === 'rtc_command' ? [e.command] : [])
      expect(commands).toMatchObject([
        { type: 'session.thinking.append', content: expect.stringContaining(String(lastObservationAt)) },
        { type: 'session.commentary.append', content: expect.stringContaining('The same observation.') },
      ])
      expect(JSON.stringify(commands[0])).toContain(String(at))
      expect(commands.every(command => Buffer.byteLength(String(command.content)) <= 500)).toBe(true)
      const issued = events.length
      const evidence = { source: 'agent_task' as const, status: 'running', summary: 'Reported finding', detail: 'Private full evidence' }
      const background = { at: Date.now(), taskId: 'state', read: () => undefined,
        readMain: () => ({ kind: 'waiting_retry' as const, retryAt: '2026-12-25T11:22:33Z' }), reports: [
        { taskId: 'report', at: Date.now(), priority: 'finding' as const, read: () => evidence },
      ] }
      for (let i = 0; i < 2; i++) manager.pushSessionUpdate(sessionId, {
        callId, kind: 'progress', status: 'working', summary: '', triggerVoiceResponse: false, background,
      })
      expect(events.slice(issued)).toMatchObject([{ type: 'rtc_command', command: {
        type: 'session.thinking.append', content: expect.stringContaining('Reported finding'),
      } }])
      expect(JSON.stringify(events.slice(issued))).not.toContain('Private full evidence')
      expect(JSON.stringify(events.slice(issued))).toContain('waiting_retry')
      expect(JSON.stringify(events.slice(issued))).toContain('subtaskReports')
      expect(JSON.stringify(await recall('review', { taskId: 'report' }))).toContain('Private full evidence')
      const since = events.length
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', priority: 'finding',
        summary: 'Time-sensitive result', triggerVoiceResponse: true })
      manager.pushSessionUpdate(sessionId, { callId, kind: 'waiting', continuing: true, status: 'idle',
        summary: 'Pending more input', triggerVoiceResponse: true })
      await Promise.resolve()
      expect(JSON.stringify(events.slice(since)).match(/Time-sensitive result/gu)).toHaveLength(1)
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
        background: { at: Date.now(), taskId: 'stopped', read: () => undefined,
          readMain: () => ({ kind: 'paused', reason: 'user_stopped' }) } })
      const pausedAt = events.length
      manager.pushSessionUpdate(sessionId, { callId, requestId: 'side', kind: 'completed', status: 'completed',
        triggerVoiceResponse: true, summary: 'Just the answer.' })
      const spoken = JSON.stringify(events.slice(pausedAt))
      expect(spoken).toContain('kind=reply status=completed mainTask=paused')
      expect(spoken).not.toContain('kind=completed')
      const reply = JSON.stringify(await recall('after', { brief_only: true }))
      expect(reply).toContain('Just the answer.')
      expect(reply).toContain('user_stopped')
      expect(reply).not.toMatch(/Time-sensitive result|Private full evidence/u)
    } finally { await manager.shutdownAll() }
  })

  it.each(['active', 'later-brief', 'muted', 'revoked', 'resumed', 'other-check'] as const)(
    'only refreshes the authorized observation clock once on RTC speech (%s)', async scenario => {
      const manager = new LiveVoiceSessionManager(), sessionId = 'rtc-age'
      const commands: Record<string, unknown>[] = []
      const started = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory: () => [] }, persistTurn: async () => true,
        onEvent: e => { if (e.type === 'rtc_command') commands.push(e.command) },
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      const callId = started.callId!
      try {
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
        vi.useFakeTimers({ toFake: ['Date'] })
        const at = Date.now(), lastObservationAt = at - 30_000
        let visible = true, observation = lastObservationAt
        const checkpoint = () => manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', summary: '', triggerVoiceResponse: false,
          background: { at, taskId: 'private-key', readMain: () => ({ kind: 'waiting', reason: 'model_blocked' }),
            read: () => visible ? { source: 'goal', status: 'model_blocked', summary: 'Earlier check', lastObservationAt: observation } : undefined } })
        if (scenario !== 'later-brief') checkpoint()
        manager.pushSessionUpdate(sessionId, { callId, kind: 'waiting', status: 'idle', continuing: true, lastObservationAt,
          summary: 'Waiting for the next check', triggerVoiceResponse: true })
        if (scenario === 'later-brief') checkpoint()
        const start = commands.length
        if (scenario === 'revoked') visible = false
        if (scenario === 'other-check') observation = at
        if (scenario === 'resumed') manager.pushSessionUpdate(sessionId, {
          callId, kind: 'incomplete', status: 'working', summary: '', triggerVoiceResponse: false,
        })
        vi.setSystemTime(at + 80_000)
        for (const start_ms of [1000, 1200, 15000]) {
          await manager.handleMedia({ callId, type: 'rtc', micSilent: scenario === 'muted',
            event: { type: 'session.input_transcript.delta', start_ms, end_ms: start_ms + 200, delta: 'Hello' } })
        }
        if (scenario === 'active' || scenario === 'later-brief') {
          expect(commands.slice(start)).toMatchObject([{ type: 'session.thinking.append', delegation_id: null }])
          expect(JSON.parse(String(commands[start]!.content))).toEqual({
            goal: { historical: true, lastObservationAt, observationAgeMs: 110_000 },
          })
        } else expect(commands.slice(start)).toEqual([])
      } finally { vi.useRealTimers(); await manager.shutdownAll() }
    })

  it('limits RTC cancellation to the bound input until a fresh, finished microphone command stops all work', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const cancelTask = vi.fn(async () => ({ ok: true, stopped: true }))
    const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'queued' as const, requestId: 'pending' }))
    const { callId } = await manager.startSession({ sessionId: 'scope' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask }, onEvent: () => {}, persistTurn: async () => true,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const speak = (delta: string) => send({ type: 'session.input_transcript.delta', delta })
    const stop = (id: string, args: object) => send({ type: 'session.delegation.created',
      delegation: { id, target: 'cancel_session_task', arguments: args } })
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await send({ type: 'session.started' })
      await speak('Queue another question.')
      await send({ type: 'session.delegation.created', delegation: { id: 'add', target: 'client',
        arguments: { request: 'Queue another question.', delivery: 'queue' } } })
      await speak('Only skip the last question.')
      await stop('narrow', { followupRequestId: 'wrong' })
      expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'followup', followupRequestId: 'pending' }))
      await speak('What time is it?')
      await stop('wrong', { scope: 'session', reason: 'Cancel everything.' })
      await speak('Stop everything.')
      for (const muted of [true, false]) perception.levels({ callId, muted, speakerMuted: false, micLevel: 0, outputLevel: 0, elapsedSeconds: 1 })
      await stop('stale', { scope: 'session' })
      await send({ type: 'input_audio_buffer.speech_started' })
      await speak('全部停止')
      await stop('partial', { scope: 'session' })
      await speak('是什么意思？')
      await send({ type: 'input_audio_buffer.speech_stopped' })
      await stop('question', { scope: 'session' })
      expect(cancelTask).toHaveBeenCalledTimes(1)
      await speak('请停止整个目标。')
      await stop('all', {})
      expect(cancelTask).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'session', followupRequestId: undefined }))
      expect(cancelTask).toHaveBeenCalledTimes(2)
    } finally { await manager.shutdownAll() }
  })

  it('keeps a silent tool continuation from widening a withdrawal without a new user turn', async () => {
    const ws = createMockWebSocketHarness((sock, packet) => {
      if (packet.event_type === 'interaction.create') sock.serverSendJson({ event_type: 'interaction.created', interaction_id: 'created' })
      if (packet.event_type === 'interaction.complete') sock.serverSendJson({ event_type: 'interaction.completed' })
    })
    const manager = new LiveVoiceSessionManager()
    const model = 'gemini-live-duplex-1'
    const sessionId = 'pending-supplement'
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    const cancelTask = vi.fn(async () => ({ ok: true, stopped: true }))
    const delegateTask = vi.fn(async (): Promise<LiveVoiceDelegateResult> => ({ ok: true, delivery: 'steered', requestId: 'supplement' }))
    await manager.startSession({ sessionId, provider: 'google', model, voice: 'Fola' }, {
      configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask, recallHistory: () => [] }, onEvent: () => {},
    })
    const { serverSendJson: send, sent } = ws.sockets[0]!
    const call = (id: string, name: string, args: object) => send({ event_type: 'function_call', name, call_id: id, arguments: args })
    const speech = (id: string, text: string) => {
      const source = { transcript_id: id, source: 'user' }
      send({ event_type: 'output.transcript.start', ...source })
      send({ event_type: 'output.transcript.delta', ...source, text })
      send({ event_type: 'output.transcript.stop', ...source })
    }
    try {
      call('side', 'delegate_to_session_agent', { request: 'Read my draft.' })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledOnce())
      await new Promise<void>(resolve => setImmediate(resolve))
      speech('correction', 'Skip the draft.')
      call('quiet', 'remain_silent', {})
      call('late', 'cancel_session_task', { scope: 'session', spokenRequest: 'forged', inputItemId: 'forged' })
      await vi.waitFor(() => expect(sent.find(p => p.call_id === 'late')?.result).toMatchObject({
        ok: false, stopped: false, error: 'voice_cancel_scope_expired',
      }))
      expect(cancelTask).not.toHaveBeenCalled()
      speech('ordinary', 'I was asking about something else.')
      call('unrelated', 'cancel_session_task', { scope: 'session', reason: 'Stop everything.', spokenRequest: 'Cancel all work.' })
      await vi.waitFor(() => expect(sent.find(p => p.call_id === 'unrelated')?.result).toMatchObject({
        ok: false, stopped: false, error: 'voice_cancel_scope_unconfirmed',
      }))
      expect(cancelTask).not.toHaveBeenCalled()
      // A second tool can be admitted while the caller's withdrawal of
      // a standalone voice input is still travelling to the Host.
      delegateTask.mockResolvedValueOnce({ ok: true, delivery: 'started', requestId: 'first' })
      call('first', 'delegate_to_session_agent', { request: 'First independent request' })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(2))
      await new Promise<void>(resolve => setImmediate(resolve))
      speech('local', 'Cancel just that request.')
      delegateTask.mockResolvedValueOnce({ ok: true, delivery: 'queued', requestId: 'second' })
      call('second', 'delegate_to_session_agent', { request: 'A different request', delivery: 'queue' })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(3))
      await new Promise<void>(resolve => setImmediate(resolve))
      call('withdraw', 'cancel_session_task', { scope: 'followup', followupRequestId: 'second' })
      await vi.waitFor(() => expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'followup', followupRequestId: 'first' })))
      speech('another', 'Cancel that too.')
      call('next', 'cancel_session_task', {})
      await vi.waitFor(() => expect(cancelTask).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'followup', followupRequestId: 'second' })))
      cancelTask.mockClear()
      speech('all', 'Please stop the entire task.')
      call('now', 'cancel_session_task', {})
      await vi.waitFor(() => expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'session' })))
      call('again', 'cancel_session_task', { scope: 'session' })
      await vi.waitFor(() => expect(sent.find(p => p.call_id === 'again')?.result).toMatchObject({ stopped: false }))
      expect(cancelTask).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it.each(['read', 'silent', 'progress', 'retry', 'waiting', 'continuation', 'revoked', 'paused', 'replaced', 'cancelled', 'unbound'] as const)(
    'keeps selected findings independent of a resumed Duplex dispatch (%s)', async scenario => {
      const ws = createMockWebSocketHarness((socket, packet) => {
        if (packet.event_type === 'interaction.create') socket.serverSendJson({ event_type: 'interaction.created' })
        if (packet.event_type === 'interaction.complete') socket.serverSendJson({ event_type: 'interaction.completed' })
      })
      const manager = new LiveVoiceSessionManager()
      const sessionId = 'bound-work', model = 'gemini-live-duplex-1'
      const configSnapshot = createGoogleLiveConfig({ googleModel: model })
      configSnapshot.providers.google!.modelAllowlist = [model]
      const recallHistory = vi.fn(() => [])
      let allowed = true
      const started = await manager.startSession({ sessionId, provider: 'google', model, voice: 'Fola' }, {
        configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory,
          captureFinding: (_session, _call, at) => scenario === 'unbound' ? undefined
            : { canReadFinding: () => allowed, lastObservationAt: at - 8000 } },
        onEvent: () => {},
      })
      const callId = started.callId!
      const { serverSendJson: send, sent } = ws.sockets[0]!
      const read = async (id: string, args = {}, silent = false) => {
        send({ event_type: 'function_call', call_id: id, name: silent ? 'remain_silent' : 'recall_session_history',
          arguments: silent ? {} : { brief_only: true, ...args } })
        await vi.advanceTimersByTimeAsync(0)
        const packets = sent.filter(packet => packet.call_id === id)
        expect(packets).toHaveLength(1)
        return packets[0]!.result
      }
      const note = { callId, kind: 'progress', status: 'working', triggerVoiceResponse: true } as const
      try {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        const at = Date.now()
        manager.pushSessionUpdate(sessionId, { ...note, priority: 'finding', summary: 'Selected evidence' })
        manager.pushSessionUpdate(sessionId, { ...note, priority: 'alert', summary: 'Selected qualification' })
        if (scenario !== 'continuation') {
          manager.pushSessionUpdate(sessionId, { ...note, kind: 'waiting', status: 'idle', summary: 'Old wait', continuing: true,
            reportedAt: at, lastObservationAt: at - 8000 })
        }
        if (scenario === 'replaced') allowed = false
        if (scenario !== 'waiting') {
          manager.pushSessionUpdate(sessionId, { ...note, kind: 'incomplete', triggerVoiceResponse: false, summary: '',
            continuing: scenario === 'continuation' })
        }
        if (scenario === 'revoked') allowed = false
        if (scenario === 'replaced') allowed = true
        if (scenario === 'cancelled') manager.pushSessionUpdate(sessionId, { ...note, kind: 'cancelled', status: 'idle', summary: '' })
        if (scenario === 'progress') manager.pushSessionUpdate(sessionId, { ...note, summary: 'New phase' })
        const state = scenario === 'retry' ? { kind: 'waiting_retry', retryAt: '2026-12-26T18:00:00Z' } as const
          : scenario === 'waiting' ? { kind: 'waiting', reason: 'model_blocked' } as const
          : scenario === 'paused' ? { kind: 'paused' } as const : { kind: 'working' } as const
        manager.pushSessionUpdate(sessionId, { ...note, summary: '', triggerVoiceResponse: false,
          background: { at, taskId: 'local', readMain: () => state, read: () => undefined } })
        await vi.advanceTimersByTimeAsync(19_000)
        expect(await read('wrong', { callId: 'other' })).toMatchObject({ ok: false })
        expect(JSON.stringify(sent)).not.toMatch(/Selected|Old wait/u)
        const result = await read('first', {}, scenario === 'silent')
        if (scenario !== 'waiting') expect(JSON.stringify(result)).not.toContain('Old wait')
        if (scenario === 'waiting') {
          expect(result).toMatchObject({
            mainTask: { ...state, highlights: [{ priority: 'finding' }, { priority: 'alert' }] },
            reply: { kind: 'waiting', summary: 'Old wait', historical: true, ageMs: 19_000, observationAgeMs: 27_000 },
          })
          expect(result).not.toHaveProperty('mainTask.summary')
        } else if (['read', 'silent', 'progress', 'retry', 'continuation'].includes(scenario)) {
          expect(result).toMatchObject({ mainTask: {
            ...(scenario === 'progress' ? { kind: 'progress', summary: 'New phase' } : state),
            highlights: [
              { priority: 'finding', summary: 'Selected evidence', reportedAt: at, ageMs: 19_000, lastObservationAt: at - 8000,
                observationAgeMs: 27_000, historical: true },
              { priority: 'alert', summary: 'Selected qualification', historical: true },
            ],
          } })
        } else expect(JSON.stringify(result)).not.toContain('Selected')
        expect(JSON.stringify(await read('second'))).not.toContain('Selected')
        expect(recallHistory).not.toHaveBeenCalled()
      } finally { vi.useRealTimers(); await manager.shutdownAll() }
    })

  it.each(['finding', 'pause', 'user', 'gap', 'deadline', 'revoked', 'end', 'another'] as const)(
    'settles a Duplex read during narration exactly once on %s', async reason => {
      const ws = createMockWebSocketHarness((socket, packet) => {
        if (packet.event_type === 'interaction.create') socket.serverSendJson({ event_type: 'interaction.created' })
        if (packet.event_type === 'interaction.complete') socket.serverSendJson({ event_type: 'interaction.completed' })
      })
      const manager = new LiveVoiceSessionManager()
      const sessionId = 'live-brief', model = 'gemini-live-duplex-1'
      const configSnapshot = createGoogleLiveConfig({ googleModel: model })
      configSnapshot.providers.google!.modelAllowlist = [model]
      const recallHistory = vi.fn(() => [])
      let allowed = true
      const started = await manager.startSession({ sessionId, provider: 'google', model, voice: 'Fola' }, {
        configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory, allowPhaseNarration: () => allowed },
        onEvent: () => {},
      })
      const callId = started.callId!
      const { serverSendJson: send, sent } = ws.sockets[0]!
      const replies = (id: string) => sent.filter(packet => packet.call_id === id)
      const read = (id: string, args = {}) => send({ event_type: 'function_call', name: 'recall_session_history',
        call_id: id, arguments: { brief_only: true, ...args } })
      const caption = (action: string, source = 'model') => send({
        event_type: 'output.transcript.' + action, transcript_id: source, source, text: 'speaking',
      })
      const checkpoint = { taskId: 'wait', at: Date.now() - 60_000, readMain: () => ({ kind: 'waiting' as const, reason: 'children' }),
        read: () => ({ source: 'goal' as const, status: 'children', summary: 'Last check' }) }
      const publish = (items: string[]) => manager.pushSessionUpdate(sessionId, {
        callId, kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
        background: { ...checkpoint, reports: items.map(taskId => ({
          at: Date.now(), taskId, priority: 'finding' as const, read: () => ({
            source: 'agent_task' as const, status: 'running', summary: taskId, detail: 'private full text',
          }),
        })) },
      })
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        publish([])
        read('seed')
        expect(replies('seed')).toMatchObject([{ result: { goal: { summary: 'Last check' } } }])
        caption('start')
        caption('delta')
        read('live')
        read('live')
        read('foreign', { callId: 'other' })
        expect(replies('foreign')).toMatchObject([{ is_error: true }])
        expect(replies('live')).toHaveLength(0)
        if (reason === 'end') {
          vi.useRealTimers()
          await manager.shutdownAll()
          expect(replies('live')).toHaveLength(0)
          return
        }
        if (reason === 'finding') {
          for (let i = 0; i < 4; i++) {
            await vi.advanceTimersByTimeAsync(LIVE_PROGRESS_BATCH_MS - 100)
            caption('delta')
          }
          expect(replies('live')).toHaveLength(0)
          publish(['First'])
          await vi.advanceTimersByTimeAsync(0)
          expect(replies('live')).toMatchObject([{ result: { mainTask: { kind: 'waiting' },
            subtaskReports: [{ summary: 'First' }] } }])
          expect(JSON.stringify(replies('live'))).not.toContain('Last check')
          publish(['First', 'Second'])
          read('new')
          expect(replies('new')).toMatchObject([{ result: { subtaskReports: [{ summary: 'Second' }] } }])
          expect(JSON.stringify(replies('new'))).not.toContain('First')
          expect(JSON.stringify(sent)).not.toContain('private full text')
        } else if (reason === 'user') caption('start', 'user')
        else if (reason === 'pause') caption('stop')
        else if (reason === 'gap') await vi.advanceTimersByTimeAsync(LIVE_PROGRESS_BATCH_MS)
        else if (reason === 'revoked') {
          publish(['Hidden'])
          allowed = false
        } else if (reason === 'another') {
          read('another')
          expect(replies('another')).toHaveLength(1)
        } else {
          for (let i = 0; i < 15; i++) {
            await vi.advanceTimersByTimeAsync(1000)
            caption('delta')
          }
        }
        await vi.advanceTimersByTimeAsync(0)
        expect(replies('live')).toHaveLength(1)
        if (reason === 'revoked') {
          expect(replies('live')).toMatchObject([{ is_error: true }])
          expect(JSON.stringify(sent)).not.toContain('Hidden')
        } else if (reason !== 'finding') {
          expect(replies('live')).toMatchObject([{ result: { mainTask: { kind: 'waiting' }, unchanged: true } }])
          expect(JSON.stringify(replies('live'))).not.toContain('Last check')
          caption('stop')
          read('review')
          expect(replies('review')).toMatchObject([{ result: { goal: { summary: 'Last check' } } }])
        }
        expect(recallHistory).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(16_000)
        expect(replies('live')).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await manager.shutdownAll()
      }
    })

  it('returns quick Duplex results on their actual call, keeps background evidence scoped and retires late cancellations', async () => {
    const ws = createMockWebSocketHarness((sock, packet) => {
      if (packet.event_type === 'interaction.create') sock.serverSendJson({ event_type: 'interaction.created', interaction_id: 'created' })
      if (packet.event_type === 'interaction.complete') sock.serverSendJson({ event_type: 'interaction.completed' })
    })
    const manager = new LiveVoiceSessionManager()
    const model = 'gemini-live-duplex-1'
    const sessionId = 'duplex-receipt'
    const cancelTask = vi.fn()
    const recallHistory = vi.fn(() => [])
    let i = 0
    const delegateTask = vi.fn(async () => {
      const delivery: 'started' | 'steered' = ++i === 4 ? 'steered' : 'started'
      return { ok: true, delivery, requestId: 'work-' + i }
    })
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    const started = await manager.startSession({ sessionId, provider: 'google', model, voice: 'Fola' }, {
      configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask, recallHistory }, onEvent: () => {},
    })
    const callId = started.callId!
    const { serverSendJson: send, sent } = ws.sockets[0]!
    const reply = (id: string) => sent.filter(packet => packet.call_id === id)
    const ask = (id: string) => send({ event_type: 'function_call', name: 'delegate_to_session_agent', call_id: id, arguments: { request: id } })
    const finish = (id: string, summary: string) => manager.pushSessionUpdate(sessionId, {
      callId, requestId: id, kind: 'completed', status: 'completed', summary, triggerVoiceResponse: true,
    })
    try {
      ask('first')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(1))
      await Promise.resolve()
      expect(reply('first')).toHaveLength(0)
      finish('work-1', 'Confirmed')
      await vi.waitFor(() => expect(reply('first')).toMatchObject([{ result: { taskStatus: 'completed', summary: 'Confirmed' } }]))
      ask('second')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(2))
      await new Promise<void>(resolve => setImmediate(resolve))
      const speech = { transcript_id: 'interrupt', source: 'user' }
      send({ event_type: 'output.transcript.start', ...speech })
      await vi.waitFor(() => expect(reply('second')).toMatchObject([{ result: { delivery: 'started' } }]))
      finish('work-2', 'Late reply')
      send({ event_type: 'output.transcript.delta', ...speech, text: 'Cancel' })
      send({ event_type: 'output.transcript.stop', ...speech })
      send({ event_type: 'function_call', name: 'remain_silent', call_id: 'quiet', arguments: {} })
      await vi.waitFor(() => expect(reply('quiet')).toHaveLength(1))
      send({ event_type: 'function_call', name: 'cancel_session_task', call_id: 'late', arguments: {} })
      await vi.waitFor(() => expect(reply('late')).toMatchObject([{ result: { stopped: false } }]))
      expect(cancelTask).not.toHaveBeenCalled()
      send({ event_type: 'function_call', name: 'cancel_session_task', call_id: 'expired', arguments: { scope: 'session' } })
      await vi.waitFor(() => expect(reply('expired')).toMatchObject([{ result: { stopped: false } }]))
      expect(cancelTask).not.toHaveBeenCalled()
      cancelTask.mockResolvedValue({ ok: true, stopped: true })
      const explicit = { transcript_id: 'stop-all', source: 'user' }
      send({ event_type: 'output.transcript.start', ...explicit })
      send({ event_type: 'output.transcript.delta', ...explicit, text: 'Cancel all work.' })
      send({ event_type: 'output.transcript.stop', ...explicit })
      send({ event_type: 'function_call', name: 'cancel_session_task', call_id: 'explicit', arguments: { scope: 'session' } })
      await vi.waitFor(() => expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'session' })))
      expect(reply('second')).toHaveLength(1)
      const before = sent.length
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
        background: { at: Date.now() - 12_000, taskId: 'receipt',
          readMain: () => ({ kind: 'waiting_retry', retryAt: '2026-12-25T11:22:33Z' }), read: () => ({
          source: 'agent_task', status: 'completed', summary: 'Current finding', detail: 'Evidence on demand',
        }) } })
      expect(JSON.stringify(sent.slice(before))).not.toContain('Current finding')
      const read = (id: string, args: object) => send({ event_type: 'function_call', name: 'recall_session_history', call_id: id, arguments: args })
      read('short', { brief_only: true })
      await vi.waitFor(() => expect(reply('short')).toMatchObject([{ result: {
        mainTask: { kind: 'waiting_retry', retryAt: '2026-12-25T11:22:33Z' },
        reply: { kind: 'completed', summary: 'Late reply' },
        subtask: { status: 'completed', summary: 'Current finding', taskId: 'receipt' },
      } }]))
      expect(JSON.stringify(reply('short'))).not.toContain('Evidence on demand')
      expect(reply('short')).toHaveLength(1)
      read('detail', { taskId: 'receipt' })
      await vi.waitFor(() => expect(JSON.stringify(reply('detail'))).toContain('Evidence on demand'))
      expect(recallHistory).not.toHaveBeenCalled()
      const batchIndex = sent.length
      const report = (taskId: string, priority: 'alert' | 'finding') => ({ taskId, priority, at: Date.now(), read: () => ({
        source: 'agent_task' as const, status: 'running', summary: 'New ' + taskId, detail: 'Data for ' + taskId,
      }) })
      const one = report('first-check', 'finding')
      const two = report('second-check', 'alert')
      for (const reports of [[one], [one, two]]) {
        manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
          background: { at: Date.now(), taskId: 'state', read: () => undefined, reports } })
      }
      expect(JSON.stringify(sent.slice(batchIndex))).not.toMatch(/first-check|second-check/u)
      read('findings', { brief_only: true })
      await vi.waitFor(() => expect(reply('findings')).toMatchObject([{ result: {
        subtaskReports: [{ priority: 'finding', summary: 'New first-check' }, { priority: 'alert', summary: 'New second-check' }],
      } }]))
      expect(JSON.stringify(reply('findings'))).not.toContain('Data for')
      read('proof', { taskId: 'first-check' })
      await vi.waitFor(() => expect(JSON.stringify(reply('proof'))).toContain('Data for first-check'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        ask('slow')
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(reply('slow')).toHaveLength(0)
        manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', triggerVoiceResponse: true,
          priority: 'alert', summary: 'Review required' })
        await vi.advanceTimersByTimeAsync(8_000)
        expect(reply('slow')).toMatchObject([{ result: { delivery: 'started', taskStatus: 'pending',
          mainTask: { priority: 'alert', summary: 'Review required' } } }])
        expect(reply('slow')[0]?.result).not.toHaveProperty('subtaskReports')
        send({ event_type: 'function_call', name: 'remain_silent', call_id: 'quiet', arguments: {} })
        await vi.advanceTimersByTimeAsync(0)
        expect(reply('quiet')).toMatchObject([{ result: { silent: true } }])
        expect(JSON.stringify(reply('quiet'))).not.toContain('Review required')
        finish('work-3', 'Slow result')
        expect(reply('slow')).toHaveLength(1)
      } finally { vi.useRealTimers() }
      send({ event_type: 'output.transcript.start', transcript_id: 'next', source: 'user' })
      send({ event_type: 'output.transcript.stop', transcript_id: 'next', source: 'user' })
      ask('steer')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(4))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reply('steer')).toHaveLength(0)
      cancelTask.mockResolvedValue({ ok: false, stopped: false, taskStatus: 'merged' })
      send({ event_type: 'function_call', name: 'cancel_session_task', call_id: 'merged', arguments: { followupRequestId: 'forged' } })
      await vi.waitFor(() => expect(cancelTask).toHaveBeenLastCalledWith(expect.objectContaining({ followupRequestId: 'work-4' })))
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', answeredRequestId: 'work-4',
        triggerVoiceResponse: true, summary: 'Answered during continuation' })
      await vi.waitFor(() => expect(reply('steer')).toMatchObject([{ result: {
        delivery: 'steered', taskStatus: 'progress', summary: 'Answered during continuation',
      } }]))
      // The user's next subject is a separate transcript. Its presence alone
      // must not widen a late withdrawal after the original reply has arrived.
      ask('another')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(5))
      await new Promise<void>(resolve => setImmediate(resolve))
      const next = { transcript_id: 'question', source: 'user' }
      send({ event_type: 'output.transcript.start', ...next })
      send({ event_type: 'output.transcript.delta', ...next, text: 'I have a different question.' })
      send({ event_type: 'output.transcript.stop', ...next })
      finish('work-5', 'Independent answer')
      const count = cancelTask.mock.calls.length
      send({ event_type: 'function_call', name: 'cancel_session_task', call_id: 'widen', arguments: { scope: 'session' } })
      await vi.waitFor(() => expect(reply('widen')).toMatchObject([{ result: { stopped: false, scope: 'followup', taskStatus: 'already_settled' } }]))
      expect(cancelTask).toHaveBeenCalledTimes(count)
      manager.pushSessionUpdate(sessionId, { callId, kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '',
        background: { at: Date.now(), taskId: 'stopped', read: () => undefined,
          readMain: () => ({ kind: 'paused', reason: 'user_stopped' }) } })
      ask('independent')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(6))
      finish('work-6', 'A separate answer')
      await vi.waitFor(() => expect(reply('independent')).toMatchObject([{ result: {
        taskStatus: 'completed', summary: 'A separate answer', mainTask: { kind: 'paused', reason: 'user_stopped' },
      } }]))
      for (const id of ['first-read', 'again']) {
        read(id, { brief_only: true })
        await vi.waitFor(() => expect(reply(id)).toMatchObject([{ result: {
          mainTask: { kind: 'paused', reason: 'user_stopped' }, reply: { kind: 'completed', summary: 'A separate answer' },
        } }]))
        expect(JSON.stringify(reply(id)).match(/A separate answer/gu)).toHaveLength(1)
      }
      ask('close')
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(7))
    } finally { await manager.shutdownAll() }
    expect(reply('close')).toHaveLength(0)
  })
})

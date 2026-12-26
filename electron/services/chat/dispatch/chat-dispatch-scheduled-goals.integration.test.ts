// SPDX-License-Identifier: MPL-2.0
import { admittedUserTurn, catalogCall, createCoreProfileSession, harness, installChatDispatchHarnessLifecycle } from './test-support/chat-dispatch-harness'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import { UPDATE_CHAT_GOAL_TOOL_NAME } from '@shared/chat/chatGoalTools'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { currentScheduledTaskService } from '../../harness/schedules/scheduled-task-service'
import { getMessages } from '../../persistence/database/app-database'

describe('Goal handoff between scheduled checks and a Live conversation', () => {
  installChatDispatchHarnessLifecycle('scheduled-goals-')

  it('recognizes an absent wake, a relative check and its queued delivery in the same reporting turn', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'relative-wake'
    createCoreProfileSession(sessionId, 'Relative wake')
    const goals = currentChatGoalController()!
    const scheduler = currentScheduledTaskService()!
    const requests: HarnessModelRequest[] = []
    const check = 'Check the active objective again.'
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      switch (requests.length) {
        case 1: yield catalogCall('wait', 'update_goal', { status: 'waiting', summary: 'External result pending.' }); break
        case 2: yield catalogCall('plan', 'schedule', { action: 'create', title: 'Check', after_ms: 90_000, prompt: check }); break
        case 3: yield catalogCall('scheduled', 'get_goal', {}); break
        case 4: {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(scheduler.list(sessionId)[0]!.nextRunAt)
          try { scheduler.tick(); scheduler.tick() } finally { clock.mockRestore() }
          yield catalogCall('queued', 'get_goal', {})
          break
        }
        case 5: yield { type: 'text_delta', delta: 'Check queued.' }; break
        case 6: yield catalogCall('done', 'update_goal', { status: 'achieved', summary: 'Result verified.' }); break
        case 7: yield { type: 'text_delta', delta: 'Verified.' }; break
        default: throw new Error('unexpected_continuation')
      }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'scheduled-item', content: 'Check the result.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'external', displayContent: 'Check the result.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({
      status: 'achieved', workCount: 2, intentRevision: 0, result: 'Result verified.',
    }), { timeout: 5000 })
    const last = (step: number) => JSON.stringify(requests[step - 1]!.messages.at(-1))
    expect(last(2)).toMatch(/wakeSource.{1,12}manual/)
    expect(last(2)).toContain('after_ms')
    expect(last(4)).toMatch(/wakeSource.{1,12}scheduled/)
    expect(last(5)).toMatch(/wakeSource.{1,12}queued/)
    expect(requests).toHaveLength(7)
    expect(requests[5]!.tools).toEqual(requests[0]!.tools)
    expect(scheduler.list(sessionId)).toMatchObject([{ status: 'delivered' }])
    expect(getMessages(sessionId).filter(row => row.role === 'user').map(row => row.content)).toEqual(['Check the result.', check])
  })

  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])('returns a scheduled check to its own waiting Goal (recurring %s, voice edit %s)', async (recurring, revise) => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'scheduled-goal-' + recurring + '-' + revise
    createCoreProfileSession(sessionId, 'Scheduled Goal')
    const requests: HarnessModelRequest[] = []
    const goals = currentChatGoalController()!
    const scheduler = currentScheduledTaskService()!
    const check = 'Check the second batch now.'
    const extra = 'Include the total as well.'
    const revised = check + ' ' + extra
    let editing = false
    let sideSteps = 0
    const at = Date.now() + 60_000
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (editing) {
        const task = scheduler.list(sessionId)[0]!
        if (++sideSteps === 1) yield catalogCall('edit', 'schedule', { action: 'update', id: task.id, expected_revision: task.revision, prompt: revised })
        else yield { type: 'text_delta', delta: 'Updated the check.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      requests.push(request)
      const index = requests.length
      if (index === 1) {
        yield catalogCall('plan', 'schedule', { action: 'create', title: 'Check', at: new Date(at).toISOString(), prompt: check, ...(recurring && { every_ms: 60_000 }) })
      } else if (index === 2) {
        yield catalogCall('wait', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'First batch checked.' })
      } else if (index === 4) {
        yield catalogCall('forbidden', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'end', goalId: 'original', intentRevision: 0 })
      } else if (index === 5) {
        yield catalogCall('finish', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'achieved', summary: 'Both batches verified.' })
      } else {
        if (index > 6) throw new Error('unexpected_continuation')
        yield { type: 'text_delta', delta: index === 3 ? 'Waiting for the next check.' : 'All checks passed.' }
      }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'batch-request-' + recurring, content: 'Check both batches.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'batch-user-' + recurring, displayContent: 'Check both batches.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({
      status: 'waiting', waitReason: 'model_blocked', workCount: 1, activeWorkCount: 0,
    }), { timeout: 2000 })
    expect(scheduler.list(sessionId)).toHaveLength(1)
    expect(JSON.stringify(requests[2]!.messages)).toContain(new Date(at).toISOString())
    expect(JSON.stringify(requests[2]!.messages)).not.toContain('goalOrigin')
    if (revise) {
      const { createHostLiveVoiceSessionAgentBridge } = await import('../../voice/live-session-context-bridge')
      const { livePerception } = await import('../../voice/live-perception-coordinator')
      const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
        false, async id => ({ ok: true, callId: id }), async () => true)
      editing = true
      try {
        const result = await createHostLiveVoiceSessionAgentBridge().delegateTask({ sessionId, callId, request: extra, modelTurn: 1 })
        expect(result).toMatchObject({ ok: true })
        await vi.waitFor(() => {
          expect(sideSteps).toBe(2)
          expect(currentChatTurnControlService()!.read(sessionId).active).toBe(false)
        }, { timeout: 2000 })
        expect(scheduler.list(sessionId)[0]?.prompt).toBe(revised)
        expect(goals.readCurrent(sessionId)).toMatchObject({ waitReason: 'model_blocked', workCount: 1, intentRevision: 0 })
      } finally {
        editing = false
        livePerception.end(callId!)
      }
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    try { scheduler.tick(); scheduler.tick() } finally { clock.mockRestore() }
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({
      id: 'original', status: 'achieved', workCount: 2, intentRevision: 0, result: 'Both batches verified.',
    }), { timeout: 2000 })
    expect(requests).toHaveLength(6)
    expect(requests[3]!.context.some(item => item.id === 'goal-policy')).toBe(true)
    expect(JSON.stringify(requests[4]!.messages)).toContain('chat_goal_human_authority_required')
    expect(requests[3]!.tools).toEqual(requests[0]!.tools)
    expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.content))
      .toEqual(revise ? ['Check both batches.', extra, revised] : ['Check both batches.', check])
    expect(currentChatTurnControlService()!.read(sessionId).goalHistory).toHaveLength(1)
    if (recurring) {
      const task = scheduler.list(sessionId)[0]!
      expect(task.status).toBe('paused')
      scheduler.update(sessionId, { id: task.id, expected_revision: task.revision, action: 'delete' })
    }
  })

  it.each(['future', 'queued', 'new'])('continues the current criteria without replaying stale check text (%s)', async timing => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'check-criteria-' + timing
    createCoreProfileSession(sessionId, 'Criteria')
    const goals = currentChatGoalController()!
    const scheduler = currentScheduledTaskService()!
    const control = currentChatTurnControlService()!
    const check = 'Instructions for the previous revision.'
    const followup = 'Also report the top team when ready.'
    const criteria = 'Include the largest department.'
    const plan = { action: 'create', title: 'Review', after_ms: 85_000, scope: 'goal_check' }
    const requests: HarnessModelRequest[] = []
    let phase = 'plan', step = 0
    const tick = () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(scheduler.list(sessionId)[0]!.nextRunAt)
      try { scheduler.tick() } finally { clock.mockRestore() }
    }
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      step++
      if (phase === 'plan' && step === 1 && timing !== 'new') yield catalogCall('plan', 'schedule', { ...plan, prompt: check })
      else if (phase === 'plan' && step === (timing === 'new' ? 1 : 2)) yield catalogCall('wait', 'update_goal', { status: 'waiting', summary: 'Waiting for the file.' })
      else if (phase === 'edit' && step === 1) {
        if (timing === 'queued') tick()
        yield catalogCall('edit', 'update_goal', { status: 'edit', goalId: 'original', intentRevision: 0, completionCriteria: criteria })
      } else if (phase === 'edit' && step === 2 && timing === 'new') {
        yield catalogCall('fresh', 'schedule', { ...plan, prompt: 'Check the latest input.' })
      } else if (phase === 'check' && step === 1) {
        yield catalogCall('finish', 'update_goal', { status: 'achieved', summary: 'Verified new criteria.' })
      } else {
        if (phase === 'edit') { phase = 'check'; step = 0 }
        else if (step > 3) throw new Error('unexpected_continuation')
        yield { type: 'text_delta', delta: 'Acknowledged.' }
      }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'review', content: 'Check the files.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'first', displayContent: 'Check the files.' },
    } })
    await vi.waitFor(() => expect(control.read(sessionId)).toMatchObject({ active: false, goal: { status: 'waiting', activeWorkCount: 0 } }), { timeout: 3500 })
    const due = scheduler.list(sessionId)[0]?.nextRunAt
    const { createHostLiveVoiceSessionAgentBridge } = await import('../../voice/live-session-context-bridge')
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    try {
      phase = 'edit'
      step = 0
      const reply = await createHostLiveVoiceSessionAgentBridge().delegateTask({ sessionId, callId, request: followup, modelTurn: 1 })
      expect(reply).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(phase).toBe('check'), { timeout: 3500 })
      if (timing !== 'queued') {
        await vi.waitFor(() => expect(control.read(sessionId)).toMatchObject({ active: false, goal: { status: 'waiting', workCount: 1 } }))
        if (due) expect(scheduler.list(sessionId)[0]?.nextRunAt).toBe(due)
        expect(goals.waitingWake(goals.readCurrent(sessionId)!)).toMatchObject({ wakeSource: 'scheduled' })
        tick()
      }
      await vi.waitFor(() => expect(control.read(sessionId)).toMatchObject({ queue: [], active: false, pausedReason: null,
        goalHistory: [{ id: 'original', workCount: 2, intentRevision: 1, status: 'achieved', result: 'Verified new criteria.' }],
      }), { timeout: 4000 })
      const final = requests.at(-2)!
      expect(final.context.some(item => item.id === 'goal-policy')).toBe(true)
      // The policy stays stable. The validated edit is a structured tool receipt in history.
      expect(final.messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes(criteria))).toBe(true)
      expect(getMessages(sessionId).filter(row => row.role === 'user').map(row => row.content))
        .toEqual(['Check the files.', followup, ...(timing === 'new' ? ['Check the latest input.'] : [])])
    } finally { livePerception.end(callId!) }
  })

  it('drops an overdue Goal check after success, but dispatches a separate reminder created in that very turn', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'check-and-reminder'
    createCoreProfileSession(sessionId, 'Independent reminder')
    const goals = currentChatGoalController()!
    const scheduler = currentScheduledTaskService()!
    const queue = currentChatTurnControlService()!
    const requests: HarnessModelRequest[] = []
    const plan = { action: 'create', title: 'Follow up', after_ms: 80_000 }
    const check = 'Review the outstanding result.'
    const reminder = 'Tell me about the meeting.'
    let queued = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      switch (requests.length) {
        case 1: yield catalogCall('plan', 'schedule', { ...plan, prompt: check }); break
        case 2: yield catalogCall('reminder', 'schedule', { ...plan, prompt: reminder, scope: 'independent' }); break
        case 3: {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Math.max(...scheduler.list(sessionId).map(t => t.nextRunAt)))
          try { scheduler.tick() } finally { clock.mockRestore() }
          queued = queue.read(sessionId).queue.length
          yield catalogCall('done', 'update_goal', { status: 'achieved', summary: 'Verified before the queue drained.' })
          break
        }
        case 4: yield { type: 'text_delta', delta: 'Verified.' }; break
        case 5: yield { type: 'text_delta', delta: 'Meeting.' }; break
        default: throw new Error('unexpected_continuation')
      }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'review-request', content: 'Check once. Also remind me.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'review-user', displayContent: 'Check once. Also remind me.' },
    } })
    await vi.waitFor(() => expect(queue.read(sessionId)).toMatchObject({
      goalHistory: [{ status: 'achieved', workCount: 1 }], active: false, queue: [], pausedReason: null,
    }), { timeout: 5000 })
    expect(queued).toBe(2)
    expect(requests).toHaveLength(5)
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain('goal_check')
    expect(JSON.stringify(requests[2]!.messages.at(-1))).toContain('independent')
    expect(JSON.stringify(requests[2]!.messages)).not.toContain('goalOrigin')
    expect(getMessages(sessionId).filter(row => row.role === 'user').map(row => row.content))
      .toEqual(['Check once. Also remind me.', reminder])
  })

  it.each(['stop', 'pause', 'delete', 'update'])('retires a queued check before dispatch after %s', async action => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'scheduled-then-' + action
    createCoreProfileSession(sessionId, 'Queued check')
    const goals = currentChatGoalController()!
    const scheduler = currentScheduledTaskService()!
    const queue = currentChatTurnControlService()!
    const at = Date.now() + 60_000
    let step = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      step++
      if (step === 1) yield catalogCall('plan', 'schedule', { action: 'create', title: 'Check', at: new Date(at).toISOString(), prompt: 'Old check.', ...(action !== 'stop' && { every_ms: 60_000 }) })
      else if (step === 2) yield catalogCall('wait', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'Pending.' })
      else yield { type: 'text_delta', delta: 'Waiting.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'original', send: {
      sessionId, requestId: 'pending', content: 'Check later.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'pending-user', displayContent: 'Check later.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ waitReason: 'model_blocked', activeWorkCount: 0 }))
    queue.act({ sessionId, type: 'pause', expectedRevision: queue.read(sessionId).revision })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    try { scheduler.tick() } finally { clock.mockRestore() }
    expect(queue.read(sessionId).queue).toHaveLength(1)
    expect(goals.waitingWake(goals.readCurrent(sessionId)!)).toMatchObject({ wakeSource: 'queue_paused' })
    if (action === 'stop') goals.pause(sessionId, 'user_stopped')
    else {
      const timer = scheduler.list(sessionId)[0]!
      scheduler.update(sessionId, { action, id: timer.id, expected_revision: timer.revision,
        ...(action === 'update' && { prompt: 'Revised check.' }) })
    }
    queue.act({ sessionId, type: 'resume', expectedRevision: queue.read(sessionId).revision })
    await vi.waitFor(() => expect(queue.read(sessionId)).toMatchObject({ queue: [], active: false, pausedReason: null }))
    expect(step).toBe(3)
    expect(getMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(1)
    expect(goals.readCurrent(sessionId)).toMatchObject({ id: 'original', waitReason: action === 'stop' ? 'user_stopped' : 'model_blocked' })
    if (action !== 'stop') expect(goals.waitingWake(goals.readCurrent(sessionId)!)).toMatchObject({ wakeSource: 'manual' })
  })

  it('still delivers an independent reminder once when a stale check ahead of it was removed', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'independent-reminder'
    createCoreProfileSession(sessionId, 'Reminders')
    // A regular schedule is created in an existing chat with a saved route.
    const { dispatchChatToSession } = await import('./chat-runtime')
    const user = admittedUserTurn({ messageId: 'reminder-owner', displayContent: 'Remind me.' })
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      yield { type: 'text_delta', delta: 'Ready.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    expect(await dispatchChatToSession({ sessionId, userMessageId: user.messageId, content: user.displayContent,
      rawUserContent: user.displayContent, userTurnAdmission: user, rendererUserTurnClaim: 'new', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off', emitResponses: false })).toMatchObject({ ok: true })
    const scheduler = currentScheduledTaskService()!
    const control = currentChatTurnControlService()!
    control.act({ sessionId, type: 'pause', expectedRevision: control.read(sessionId).revision })
    const at = Date.now() + 60_000
    const rule = { title: 'Reminder', at: new Date(at).toISOString(), prompt: 'Original.' }
    const first = scheduler.create(sessionId, 'old', rule)
    scheduler.create(sessionId, 'new', { ...rule, at: new Date(at + 1).toISOString(), prompt: 'Still relevant.' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at + 2)
    try { scheduler.tick() } finally { clock.mockRestore() }
    expect(control.read(sessionId).queue).toHaveLength(2)
    scheduler.update(sessionId, { id: first.id, action: 'delete', expected_revision: scheduler.get(sessionId, first.id)!.revision })
    let requests = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests++
      const history = JSON.stringify(request.messages)
      expect(history).toContain('Still relevant.')
      expect(history).not.toContain('Original.')
      yield { type: 'text_delta', delta: 'Received.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    control.act({ sessionId, type: 'resume', expectedRevision: control.read(sessionId).revision })
    await vi.waitFor(() => expect(control.read(sessionId)).toMatchObject({ queue: [], active: false, pausedReason: null }))
    expect(requests).toBe(1)
    expect(getMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(2)
  })

  it('delivers dated checkpoints without renewing their age on telemetry, then retires them on pause', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'checkpoint-live'
    createCoreProfileSession(sessionId, 'Checkpoint')
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { createHostLiveVoiceSessionAgentBridge } = await import('../../voice/live-session-context-bridge')
    const { LiveTaskHandoff } = await import('../../voice/live-task-updates')
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const updates: number[] = []
    let detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(sessionId, update => {
      if (update.background !== undefined) {
        handoff.observe(update)
        if (update.background) updates.push(update.background.at)
      }
    }, callId)
    let step = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      step++
      if (step === 1) yield catalogCall('plan', 'schedule', { action: 'create', title: 'Check', at: new Date(Date.now() + 60000).toISOString(), prompt: 'Check again.' })
      else if (step === 2) yield catalogCall('first', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'progress', summary: 'Preparing.' })
      else if (step === 3) yield catalogCall('second', UPDATE_CHAT_GOAL_TOOL_NAME, { status: 'waiting', summary: 'One of two checked.' })
      else yield { type: 'text_delta', delta: 'Waiting.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const goals = currentChatGoalController()!
    try {
      goals.create({ type: 'goal_create', sessionId, goalId: 'background-goal', send: {
        sessionId, requestId: 'background-request', content: 'Check both batches.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'background-user', displayContent: 'Check both batches.' },
      } })
      await vi.waitFor(() => expect(updates).toHaveLength(1), { timeout: 5000 })
      const brief = handoff.backgroundBrief()!
      expect(brief).toMatchObject({ source: 'goal', summary: 'One of two checked.', status: 'model_blocked',
        wakeSource: 'scheduled', scheduledWakeAt: expect.any(String) })
      expect(brief.ageMs).toBeGreaterThan(1500)
      currentChatTurnControlService()!.read(sessionId)
      expect(handoff.backgroundBrief()!.ageMs).toBeGreaterThanOrEqual(brief.ageMs)
      // A subscription established after the last progress event must not wait
      // for another turn, start work, or disclose completed chat history.
      detach()
      expect(handoff.backgroundBrief()).toBeUndefined()
      const joined = new LiveTaskHandoff(callId!)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(sessionId, update => joined.observe(update), callId)
        await vi.advanceTimersByTimeAsync(2500)
        expect(joined.backgroundBrief()).toMatchObject({ status: 'model_blocked', summary: 'One of two checked.' })
        expect(joined.backgroundBrief()!.ageMs).toBeGreaterThanOrEqual(brief.ageMs)
        const origin = currentScheduledTaskService()!.list(sessionId)[0]!.goalOrigin
        const wake = goals.bindScheduledWork(sessionId, origin)!
        expect(wake).toBeDefined()
        await vi.advanceTimersByTimeAsync(2500)
        const running = joined.backgroundBrief()
        expect(running).toMatchObject({ status: 'running', taskId: expect.any(String) })
        expect(running).not.toHaveProperty('summary')
        const history = joined.recall({ taskId: running?.taskId })
        expect(history).toMatchObject({ source: 'goal', historical: true, excerpts: [{ text: 'One of two checked.' }] })
        expect('ageMs' in history && history.ageMs).toBeGreaterThanOrEqual(running!.ageMs)
        goals.act({ type: 'goal_action', action: 'pause', goalId: 'background-goal', sessionId })
        goals.finish(wake, { succeeded: false })
        expect(joined.recall({ taskId: running?.taskId }).ok).toBe(false)
        expect(step).toBe(4)
      } finally { vi.useRealTimers() }
      expect(joined.backgroundBrief()).toBeUndefined()
      const scheduler = currentScheduledTaskService()!
      const [pending] = scheduler.list(sessionId)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(pending!.nextRunAt)
      try { scheduler.tick() } finally { clock.mockRestore() }
      expect(scheduler.get(sessionId, pending!.id)).toMatchObject({ status: 'paused', lastError: expect.stringContaining('schedule_goal_suspended') })
      expect(currentChatTurnControlService()!.read(sessionId).queue).toHaveLength(0)
      expect(step).toBe(4)
    } finally {
      detach()
      livePerception.end(callId!)
      const scheduler = currentScheduledTaskService()!
      for (const task of scheduler.list(sessionId)) scheduler.update(sessionId, { id: task.id, expected_revision: task.revision, action: 'delete' })
    }
  }, 10000)
})

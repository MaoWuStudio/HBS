// SPDX-License-Identifier: MPL-2.0
import { call, fixture, grantWorkspacePermissionProfile, installAgentTaskDispatchHarnessLifecycle, results, send } from './test-support/agent-task-dispatch-harness'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { getDb } from '../../persistence/database/app-database'
import { listSessionInboxEvents, readCommittedConsumerTurnIdsForEvent } from '../../persistence/database/session-async-state-store'
import { replaceLatestSessionUserTurn } from '../../persistence/database/session-history-rewind'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { createHostLiveVoiceSessionAgentBridge } from '../../voice/live-session-context-bridge'
import { lastLiveObservationAt } from '../../voice/live-background-work'
import { livePerception } from '../../voice/live-perception-coordinator'
import { LiveTaskHandoff } from '../../voice/live-task-updates'
import { getActiveMainSessionOperationOwner } from '../../session-operations/main-session-operation-admission'

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { open, promise }
}

function reviewSession() {
  fixture.workspaceTools = true
  const { id } = createMainOwnedSession({ title: 'Review', provisional: false, initialMetadata: {
    preferredWorkspaceId: 'native-tool-workspace', preferredWorkspacePath: fixture.workspaceRoot,
  } })
  const file = join(fixture.workspaceRoot, id + '.txt')
  writeFileSync(file, 'Private review material')
  grantWorkspacePermissionProfile(id, 'user')
  return { id, file }
}

describe('explicit child progress through the parent inbox', () => {
  installAgentTaskDispatchHarnessLifecycle('agent-reports-')

  it.each(['main', 'child'])('separates a %s retry from completion of the other work', async retrying => {
    const { id } = createMainOwnedSession({ title: 'Checks', provisional: false })
    const { callId } = await livePerception.start({ sessionId: id, rootSessionId: id, actorKind: 'chat', actorLabel: 'chat' },
      false, async token => ({ ok: true, callId: token }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const join = () => createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(id, update => handoff.observe(update), callId)
    let detach = retrying === 'main' ? join() : undefined
    const parent = gate()
    const goals = currentChatGoalController()!
    let step = 0, failed = false, resumed = false
    fixture.model = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      const isChild = request.sessionId !== id
      if (!isChild && step++ === 0) {
        yield call(request, 'child', 'dispatch_agent_task', { title: 'Review', prompt: 'Private assignment.' })
      } else if (!failed && isChild === (retrying === 'child')) {
        failed = true
        yield { type: 'error', message: 'Private provider detail', code: 'private_code', retryable: true, retryAfterMs: 5000 }
        return
      } else if (isChild) {
        yield { type: 'text_delta', delta: 'First pass only.' }
      } else if (step === 2) {
        yield { type: 'text_delta', delta: 'Checking.' }
      } else if (!resumed) {
        resumed = true
        await parent.promise
        yield call(request, 'done', 'update_goal', { status: 'achieved', summary: 'Review complete.' })
      } else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      goals.create({ type: 'goal_create', goalId: 'review', sessionId: id, send: {
        sessionId: id, requestId: 'review', content: 'Check the result.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'owner', displayContent: 'Check the result.' },
      } })
      await vi.waitFor(() => expect(failed).toBe(true), { timeout: 3500 })
      // Join the child case mid-retry. The observer must not need a new turn or recover historical tasks.
      detach ??= join()
      const during = retrying === 'main'
        ? { mainTask: { kind: 'waiting_retry', retryAt: expect.any(String) }, subtask: { status: 'completed', summary: 'First pass only.' } }
        : { mainTask: { kind: 'waiting', reason: 'children' }, subtask: { status: 'waiting_retry', retryAt: expect.any(String) } }
      await vi.waitFor(() => expect(handoff.workBrief('pending')).toMatchObject(during), { timeout: 4800 })
      const brief = handoff.workBrief('changes')
      expect(brief).toMatchObject(during)
      expect(JSON.stringify(brief)).not.toMatch(/Private|private_code|requestId|sessionId/u)
      expect(handoff.workBrief('changes')).toBeUndefined()
      await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 4400 })
      expect(JSON.stringify(handoff.workBrief('requested'))).not.toContain('waiting_retry')
      await vi.waitFor(() => expect(handoff.workBrief('requested')).toMatchObject({
        mainTask: { kind: 'working' }, subtask: { status: 'completed', summary: 'First pass only.' },
      }), { timeout: 4000 })
      parent.open()
      await vi.waitFor(() => expect(goals.readCurrent(id)?.status).toBe('achieved'), { timeout: 3500 })
      expect(handoff.workBrief('requested')).toBeUndefined()
    } finally {
      parent.open()
      detach?.()
      livePerception.end(callId!)
    }
  }, 18000)

  it('keeps the completed child receipt when Goal resumption has only an older checkpoint', async () => {
    const { id } = createMainOwnedSession({ title: 'Review in progress', provisional: false })
    const { callId } = await livePerception.start({ sessionId: id, rootSessionId: id, actorKind: 'chat', actorLabel: 'chat' },
      false, async token => ({ ok: true, callId: token }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(id, update => handoff.observe(update), callId)
    const child = gate(), parent = gate()
    const goals = currentChatGoalController()!
    const result = 'Two issues were confirmed.\n\n' + 'Recheck evidence. '.repeat(20)
    let step = 0
    fixture.model = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (request.sessionId !== id) {
        await child.promise
        yield { type: 'text_delta', delta: result }
      } else if (++step === 1) {
        yield call(request, 'progress', 'update_goal', { status: 'progress', summary: 'Review pending.' })
      } else if (step === 2) {
        yield call(request, 'child', 'dispatch_agent_task', { title: 'Review', prompt: 'Private assignment.' })
      } else if (step === 3) {
        yield { type: 'text_delta', delta: 'Checking.' }
      } else if (step === 4) {
        await parent.promise
        yield call(request, 'end', 'update_goal', { status: 'achieved', summary: 'Confirmed.' })
      } else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      goals.create({ type: 'goal_create', goalId: 'review', sessionId: id, send: {
        sessionId: id, requestId: 'review', content: 'Check the result.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'owner', displayContent: 'Check the result.' },
      } })
      await vi.waitFor(() => expect(goals.readCurrent(id)?.waitReason).toBe('children'), { timeout: 3500 })
      child.open()
      await vi.waitFor(() => expect(step).toBe(4), { timeout: 3500 })
      await vi.waitFor(() => expect(handoff.backgroundBrief()).toMatchObject({
        source: 'agent_task', status: 'completed', summary: expect.stringContaining('Two issues were confirmed.'),
      }), { timeout: 4500 })
      const brief = handoff.backgroundBrief('changes')
      expect(JSON.stringify(brief)).not.toMatch(/Private assignment|Recheck evidence|Review pending/u)
      expect(handoff.recall({ taskId: brief?.taskId })).toMatchObject({ excerpts: [{ text: expect.stringContaining('Recheck evidence') }] })
      parent.open()
      await vi.waitFor(() => expect(goals.readCurrent(id)?.status).toBe('achieved'), { timeout: 3500 })
      expect(handoff.recall({ taskId: brief?.taskId }).ok).toBe(false)
    } finally {
      child.open()
      parent.open()
      detach()
      livePerception.end(callId!)
    }
  }, 16000)

  it('distinguishes a completed observation from a later checkpoint, other sessions and other turns', async () => {
    const { id, file } = reviewSession()
    const { callId } = await livePerception.start({ sessionId: id, rootSessionId: id, actorKind: 'chat', actorLabel: 'chat' },
      false, async token => ({ ok: true, callId: token }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(id, update => handoff.observe(update), callId)
    const goals = currentChatGoalController()!
    const release = gate()
    let step = 0, turnId = ''
    fixture.model = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (++step === 1) {
        turnId = request.turnId
        yield call(request, 'read-a', 'read', { path: file })
      } else if (step === 2) {
        yield call(request, 'progress', 'update_goal', { status: 'progress', summary: 'Checked one.' })
      } else if (step === 3) {
        await release.promise
        yield call(request, 'done', 'update_goal', { status: 'achieved', summary: 'Review complete.' })
      } else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      goals.create({ type: 'goal_create', goalId: 'review', sessionId: id, send: {
        sessionId: id, requestId: 'review', content: 'Check the file.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'owner', displayContent: 'Check the file.' },
      } })
      await vi.waitFor(() => expect(handoff.workBrief('pending')?.goal?.summary).toBe('Checked one.'), { timeout: 5000 })
      const at = handoff.workBrief('changes')?.goal?.lastObservationAt
      if (at === undefined) throw new Error('Missing original observation timestamp')
      expect(at).toBeLessThanOrEqual(goals.peekCurrent(id)!.progressAt!)
      const bridge = createHostLiveVoiceSessionAgentBridge()
      const receipt = bridge.captureFinding!(id, callId!, Date.now())
      expect(receipt?.lastObservationAt).toBe(at)
      expect(receipt?.canReadFinding()).toBe(true)
      expect(bridge.captureFinding!(id, 'other', Date.now())).toBeUndefined()
      expect(bridge.captureFinding!('other', callId!, Date.now())).toBeUndefined()
      expect(lastLiveObservationAt(id, turnId, at)).toBe(at)
      expect(lastLiveObservationAt(id, turnId, at - 1)).toBeUndefined()
      expect(lastLiveObservationAt('other', turnId, Date.now())).toBeUndefined()
      expect(lastLiveObservationAt(id, 'other', Date.now())).toBeUndefined()
      expect(handoff.workBrief('requested')?.goal?.lastObservationAt).toBe(at)
      release.open()
      await vi.waitFor(() => expect(goals.readCurrent(id)?.status).toBe('achieved'), { timeout: 3500 })
      expect(receipt?.canReadFinding()).toBe(false)
      expect(receipt?.canReadFinding(true)).toBe(true)
      detach()
      expect(receipt?.canReadFinding(true)).toBe(false)
    } finally {
      release.open()
      detach()
      livePerception.end(callId!)
    }
  }, 15000)

  it('releases a matching wait, retains user authority and delivers only selected evidence to Live', async () => {
    const { id, file } = reviewSession()
    const { callId } = await livePerception.start({ sessionId: id, rootSessionId: id, actorKind: 'chat', actorLabel: 'chat' },
      false, async token => ({ ok: true, callId: token }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(id, update => handoff.observe(update), callId)
    const waiting = gate(), release = gate()
    const parents: HarnessModelRequest[] = []
    const report = 'A discrepancy was found.\n\n' + 'Extra detail. '.repeat(45)
    let childReceipt: unknown
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (request.sessionId !== id) {
          const read = request.messages.find(m => m.toolResult?.callId === 'check')
          if (!read) {
            yield call(request, 'check', 'read', { path: file })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          expect(read.toolResult?.status).toBe('completed')
          if (!request.messages.some(m => m.toolResult?.callId === 'report')) {
            await waiting.promise
            yield call(request, 'report', 'send_agent_message', { report: 'finding', message: report })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          childReceipt = results(request).at(-1)
          await release.promise
          yield { type: 'text_delta', delta: 'All checks complete.' }
        } else {
          parents.push(request)
          if (parents.length === 1) {
            yield call(request, 'child', 'dispatch_agent_task', { title: 'Check', prompt: 'Private assignment.' })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (parents.length === 2) {
            const task = currentAgentTaskService()!.list(id)[0]!
            yield call(request, 'wait', 'inspect_agent_tasks', { task_id: task.id, timeout_ms: 7000 })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'Review in progress.' }
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const main = send(id, 'Delegate a review.')
    try {
      await vi.waitFor(() => expect(parents).toHaveLength(2), { timeout: 3500 })
      const service = currentAgentTaskService()!
      const task = service.list(id)[0]!
      waiting.open()
      await vi.waitFor(() => expect(childReceipt).toMatchObject({ receipt: 'stored' }), { timeout: 2000 })
      expect(await main).toMatchObject({ ok: true })
      const parent = parents[2]!
      expect(results(parent).at(-1)).toMatchObject({ timedOut: false, reported: 'finding' })
      expect(parent.messages.filter(m => m.role === 'user')).toHaveLength(1)
      expect(JSON.stringify(parent.messages)).not.toContain('A discrepancy')
      const reports = parent.context.filter(item => item.metadata?.source === 'agent-reports')
      expect(reports).toHaveLength(1)
      expect(JSON.stringify(reports)).toContain('A discrepancy')
      expect(reports[0]?.metadata?.placement).toBe('model_step')
      expect(service.get(id, task.id).executions[0]?.status).toBe('running')
      const [event] = listSessionInboxEvents(getDb(), id, 0, 'agent_message')
      expect(readCommittedConsumerTurnIdsForEvent(getDb(), event!.eventId)).toEqual([parent.turnId])
      await vi.waitFor(() => expect(JSON.stringify(handoff.backgroundBrief())).toContain('A discrepancy'), { timeout: 4500 })
      const brief = handoff.backgroundBrief('changes')
      const observedAt = getDb().prepare("SELECT timestamp FROM messages WHERE session_id=? AND role='tool' ORDER BY history_sequence LIMIT 1")
        .pluck().get(task.childSessionId)
      expect(observedAt).toBeTypeOf('number')
      expect(brief).toMatchObject({ reports: [{ priority: 'finding', taskId: expect.any(String),
        reportedAt: event!.createdAt, lastObservationAt: observedAt }] })
      expect(JSON.stringify(brief)).not.toMatch(/Private assignment|Private review|\.txt|Extra detail/u)
      const taskId = brief?.reports?.[0]?.taskId
      expect(handoff.backgroundBrief('changes')).toBeUndefined()
      expect(handoff.recall({ taskId })).toMatchObject({ excerpts: [{ text: expect.stringContaining('Extra detail') }],
        reportedAt: event!.createdAt, lastObservationAt: observedAt })
      release.open()
      await vi.waitFor(() => expect(service.get(id, task.id).executions[0]?.status).toBe('completed'))
      expect(readCommittedConsumerTurnIdsForEvent(getDb(), event!.eventId)).toEqual([parent.turnId])
      expect(JSON.stringify(handoff.backgroundBrief())).toContain('A discrepancy')
      await vi.waitFor(() => expect(getActiveMainSessionOperationOwner(id)).toBeNull())
      expect(parents.slice(3).every(request => !request.context.some(item => item.metadata?.source === 'agent-reports'))).toBe(true)
      const { authorization } = service.documentForChild(task.childSessionId)!
      replaceLatestSessionUserTurn({ sessionId: id, userMessageId: authorization.messageId })
      expect(handoff.recall({ taskId }).ok).toBe(false)
      expect(handoff.backgroundBrief()).toBeUndefined()
    } finally {
      waiting.open()
      release.open()
      detach()
      livePerception.end(callId!)
      await main
    }
  }, 16000)
})

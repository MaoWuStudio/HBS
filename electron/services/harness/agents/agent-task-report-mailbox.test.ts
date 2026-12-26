// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeHarnessSessionSnapshot, type JsonObject } from '@hongbaoshu/harness-core'
import { parseAgentTaskToolArguments, type AgentReportPriority } from '@shared/agents/agentTaskTools'
import { AgentTaskStore } from '../../persistence/database/agent-task-store'
import { listSessionInboxEvents, markAgentExecutionSourceRevoked, readCommittedConsumerTurnIdsForEvent } from '../../persistence/database/session-async-state-store'
import { createHbsHarnessAgentTaskToolResolver } from '../tool-bindings/agent-tools'
import { createHbsHarnessAsyncToolsV2Resolver } from '../tool-bindings/async-task-tools'
import { issueAgentTaskScope } from './agent-task-authority'
import { createAgentReportContext, readAgentReport } from './agent-task-reports'
import { AgentTaskService, type NativeAgentTaskOutcome } from './agent-task-service'

const sessions: { db: Database.Database; service: AgentTaskService }[] = []
afterEach(async () => {
  for (const { db, service } of sessions.splice(0)) {
    await service.shutdown()
    db.close()
  }
})

function boundary(sessionId = 'parent', turnId = 'turn') {
  return { sessionId, turnId, signal: new AbortController().signal, session: decodeHarnessSessionSnapshot({
    schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 1,
    messages: [{ id: 'user', role: 'user', content: [{ type: 'text', text: 'Check' }], createdAt: 1 }],
    turns: [{ id: turnId, status: 'running', startedAt: 1, inputMessageId: 'user', outputMessageIds: [], runtimeId: 'runtime' }],
    contextCheckpoints: [],
  }) }
}

async function start() {
  const db = new Database(':memory:')
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('parent'), ('other')")
  const reported = vi.fn()
  const pending = new Map<string, (outcome: NativeAgentTaskOutcome) => void>()
  const service = new AgentTaskService({
    store: new AgentTaskStore(() => db), reported, changed: vi.fn(), onError: vi.fn(), assertSession: vi.fn(),
    adapter: {
      validate() {}, resolveSettings: parent => parent.settings,
      readDetail: task => ({ task, messages: [], hasMore: false }),
      run: async (_task, execution, _work, signal) => new Promise(resolve => {
        pending.set(execution.id, resolve)
        signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true })
      }),
    },
  })
  sessions.push({ db, service })
  const scope = (sessionId: string) => issueAgentTaskScope({
    parentSessionId: sessionId, rootSessionId: 'parent', parentTurnId: 'turn',
    authorization: { sessionId: 'parent', messageId: 'user', content: 'Check', timestamp: 1 },
    settings: { provider: 'deepseek', thinkingTier: 'off' }, assertCurrent() {},
  })
  const task = service.spawn(scope('parent'), { title: 'Inspect', prompt: 'Review' }, 'dispatch', 'dispatch')
  const other = service.spawn(scope('parent'), { title: 'Other', prompt: 'Check' }, 'other', 'other')
  await new Promise<void>(resolve => setImmediate(resolve))
  const work = service.activeWorkForChild(task.childSessionId)!
  const publish = (requestId: string, priority: AgentReportPriority, message: string) => service.sendMailboxMessage({
    senderSessionId: task.childSessionId, senderTurnId: 'child-turn', requestId, message, to: '..', report: { work, priority },
  })
  const invoke = async (sessionId: string, name: string, args: JsonObject, v2 = false) => {
    const resolve = v2 ? createHbsHarnessAsyncToolsV2Resolver : createHbsHarnessAgentTaskToolResolver
    const tools = await resolve({
      service, sessionId, turnId: 'turn', runtimeAuthorityGeneration: 0, createScope: () => scope(sessionId),
      ...(sessionId !== 'parent' && { work: service.activeWorkForChild(sessionId) }),
    })(boundary(sessionId))
    const result = await tools.find(t => t.name === name)!.execute({
      sessionId, turnId: 'turn', modelTurn: 1, callId: 'call', arguments: args, signal: new AbortController().signal,
    })
    const part = result.content[0]
    return part?.type === 'text' ? part.text : ''
  }
  return { db, service, publish, reported, task, other, invoke, pending }
}

describe('child reports, authority and non-waking mailbox', () => {
  it('keeps steering explicit, rejects ambiguous direction or a missing child authority', async () => {
    for (const args of [{ message: 'X' }, { task_id: 'one', message: 'X' }, { report: 'other', message: 'X' },
      { task_id: 'one', execution_id: 'two', report: 'finding', message: 'X' }]) {
      expect(parseAgentTaskToolArguments('send_agent_message', args)).toBeNull()
    }
    const { db, invoke, service, task, publish } = await start()
    expect(await invoke('parent', 'send_agent_message', { report: 'finding', message: 'No' })).toContain('agent_report_requires_child')
    expect(await invoke(task.childSessionId, 'send_agent_message', { target: '/', report: 'progress', message: 'No' }, true)).toContain('invalid_report')
    expect(listSessionInboxEvents(db, 'parent')).toHaveLength(0)
    const privateMessage = { senderSessionId: task.childSessionId, senderTurnId: 'child-turn', to: '..', message: 'Private', requestId: 'silent' }
    expect(service.sendMailboxMessage(privateMessage).status).toBe('stored')
    expect(service.sendMailboxMessage(privateMessage).status).toBe('already_stored')
    expect(() => publish('silent', 'finding', 'Private')).toThrow('agent_message_replay_diverged')
    expect(listSessionInboxEvents(db, 'parent')).toHaveLength(1)
    expect(createAgentReportContext(service, 'parent', 'turn', true).collect(boundary())).toHaveLength(0)
    expect(service.hasPendingMessages('parent')).toBe(false)
  })

  it('coalesces progress without losing findings, prevents divergent replay and acknowledges only sampled data', async () => {
    const { db, service, publish, reported } = await start()
    const context = () => createAgentReportContext(service, 'parent', 'turn', false)
    const first = context()
    expect(first.collect(boundary())).toHaveLength(0)
    publish('1', 'progress', 'Old progress')
    publish('2', 'finding', 'First discrepancy')
    publish('3', 'progress', 'Current state')
    publish('4', 'finding', 'Second discrepancy')
    publish('5', 'alert', 'Needs review')
    expect(publish('5', 'alert', 'Needs review').status).toBe('already_stored')
    expect(() => publish('5', 'alert', 'Changed message')).toThrow('replay_diverged')
    expect(() => publish('5', 'progress', 'Needs review')).toThrow('replay_diverged')
    expect(reported).toHaveBeenCalledTimes(5)
    expect(service.pendingResults('parent')).toHaveLength(0)
    const view = JSON.stringify(first.collect(boundary()))
    expect(view).not.toContain('Old progress')
    for (const text of ['First discrepancy', 'Current state', 'Second discrepancy', 'Needs review']) expect(view).toContain(text)
    expect(first.collect(boundary())).toHaveLength(0)
    const retry = context()
    expect(JSON.stringify(retry.collect(boundary()))).toEqual(view)
    expect(createAgentReportContext(service, 'other', 'turn', false).collect(boundary('other'))).toHaveLength(0)
    publish('6', 'finding', 'Subsequent finding')
    retry.accepted()
    const events = listSessionInboxEvents(db, 'parent')
    expect(events.map(e => readCommittedConsumerTurnIdsForEvent(db, e.eventId).length)).toEqual([1, 1, 1, 1, 1, 0])
    expect(JSON.stringify(retry.collect(boundary()))).toContain('Subsequent finding')
    retry.accepted()
    expect(context().collect(boundary())).toEqual([])
  })

  it('closes the sampling-to-wait race once and matches V2 message waits by child identity', async () => {
    const { service, publish, task, other, invoke } = await start()
    const options = { modelVisibleOnly: true, reportedInTurn: new Set<string>() }
    const wait = (taskId: string) => service.wait('parent', taskId, undefined, 30, new AbortController().signal, options)
    publish('early', 'finding', 'Early note')
    expect(await wait(task.id)).toMatchObject({ timedOut: false, reported: 'finding' })
    expect(await wait(task.id)).toMatchObject({ timedOut: true })
    expect(await wait(other.id)).toMatchObject({ timedOut: true })
    const args = { kinds: ['message'], targets: [task.id], timeout_ms: 0 }
    expect(JSON.parse(await invoke('parent', 'wait_for_activity', args, true))).toMatchObject({ reason: 'activity' })
    const later = invoke('parent', 'wait_for_activity', { ...args, after: 'seq:1', timeout_ms: 2000 }, true)
    await new Promise<void>(resolve => setImmediate(resolve))
    publish('later', 'alert', 'New condition')
    expect(JSON.parse(await later)).toMatchObject({ reason: 'activity' })
  })

  it('pages a long V2 report on either surface, only in its parent while the source remains valid', async () => {
    const { db, service, task, other, invoke } = await start()
    const response = await invoke(task.childSessionId, 'send_agent_message', {
      target: '..', report: 'finding', message: 'Evidence'.repeat(8400),
    }, true)
    expect(JSON.parse(response)).toMatchObject({ ok: true, receipt: 'stored' })
    const event = listSessionInboxEvents(db, 'parent')[0]!
    const item = readAgentReport(service, 'parent', event)!
    expect(item.priority).toBe('finding')
    expect(readAgentReport(service, other.childSessionId, event)).toBeUndefined()
    const projected = JSON.stringify(createAgentReportContext(service, 'parent', 'turn', true).collect(boundary()))
    expect(projected).toContain(item.ref)
    expect(projected).not.toContain('Evidence')
    const first = JSON.parse(await invoke('parent', 'inspect_agent_tasks', { report_ref: item.ref }))
    expect(first).toMatchObject({ ok: true })
    expect(JSON.stringify(first)).toContain('Evidence')
    expect(JSON.parse(await invoke('parent', 'read_task_result', { ref: item.ref }, true))).toMatchObject({ ok: true })
    expect(JSON.parse(await invoke(other.childSessionId, 'read_task_result', { ref: item.ref }, true))).toMatchObject({ ok: false })
    expect(JSON.parse(await invoke('parent', 'inspect_agent_tasks', { report_ref: 'result:unrelated' }))).toMatchObject({ ok: false })
    markAgentExecutionSourceRevoked(db, task.id, task.executions[0]!.id, 'rewound')
    expect(readAgentReport(service, 'parent', event)).toBeUndefined()
    expect(JSON.parse(await invoke('parent', 'inspect_agent_tasks', { report_ref: item.ref }))).toMatchObject({ ok: false })
  })

  it('keeps a finding after settlement without replaying stale progress or accepting late messages', async () => {
    const { service, publish, pending, task } = await start()
    publish('p', 'progress', 'In progress')
    publish('f', 'finding', 'Verified')
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'Finished' })
    await vi.waitFor(() => expect(service.get('parent', task.id).executions[0]?.status).toBe('completed'))
    expect(() => publish('late', 'progress', 'Late')).toThrow()
    const context = createAgentReportContext(service, 'parent', 'turn', false)
    const view = JSON.stringify(context.collect(boundary()))
    expect(view).toContain('Verified')
    expect(view).not.toContain('In progress')
    context.accepted()
    expect(service.pendingResults('parent')).toHaveLength(1)
  })
})

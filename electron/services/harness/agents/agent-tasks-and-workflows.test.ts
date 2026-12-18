// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StageWorkflowDefinition } from '@shared/workflows/stageWorkflows'
import {
  AgentTaskStore,
  type AgentTaskAuthorizationSource,
  type AgentTaskDocument,
} from '../../persistence/database/agent-task-store'
import * as taskSamples from '../../persistence/database/agent-task-samples'
import * as databaseModule from '../../persistence/database/app-database'
import {
  listSessionInboxEvents,
  readCommittedConsumerTurnIdsForEvent,
} from '../../persistence/database/session-async-state-store'
import { StageWorkflowStore } from '../../persistence/database/stage-workflow-store'
import {
  issueHbsApprovalReviewTurnBindingFromMainSnapshot,
  resolveHbsApprovalReviewTurnBinding,
  revalidateHbsApprovalReviewTurnBinding,
} from '../../tools/permissions/approval-review-turn-binding'
import {
  isAuthorizedDelegatedAgentMessageMetadata,
  issueAgentTaskScope,
  issueAgentTaskWork,
  readAgentTaskWorkIdentity,
  resolveAgentTaskScope,
  resolveAgentTaskWork,
  retireAgentTaskWork,
} from './agent-task-authority'
import { AgentTaskService, type NativeAgentTaskAdapter, type NativeAgentTaskOutcome } from './agent-task-service'
import { resolveNativeAgentTaskSettings } from './agent-task-session'
import * as configStore from '../../config/config-store'
import { StageWorkflowService } from './stage-workflow-service'
import { readTaskResultPage } from './task-result-reader'
import { captureAgentTaskIdentityContext, captureAgentTaskResultContext } from '../chat/agent-task-result-context'

const databases: Database.Database[] = []
const services: AgentTaskService[] = []
const settleTick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
function fixture(databaseInput?: Database.Database) {
  const database = databaseInput ?? new Database(':memory:')
  if (!databaseInput) { databases.push(database); database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('root'), ('foreign')") }
  const store = new AgentTaskStore(() => database)
  const pending = new Map<string, (outcome: NativeAgentTaskOutcome) => void>()
  const changed = vi.fn(), onError = vi.fn(), validate = vi.fn()
  const service = new AgentTaskService({ store, assertSession: () => {}, changed, onError,
    adapter: { validate, resolveSettings: parent => parent.settings,
      readDetail: task => ({ task, messages: [], hasMore: false }),
      run: async (_task, execution, _work, signal) => await new Promise(resolve => {
        pending.set(execution.id, resolve)
        signal.addEventListener('abort', () => resolve({ status: 'cancelled', result: 'partial' }), { once: true })
      }),
    },
  })
  services.push(service)
  const scope = issueAgentTaskScope({ parentSessionId: 'root', rootSessionId: 'root', parentTurnId: 'parent-turn',
    authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 }, settings: { provider: 'deepseek', thinkingTier: 'off' }, assertCurrent: () => {} })
  return { database, store, service, scope, pending, changed, onError, validate }
}
describe('native agent task lifecycle', () => {
  afterEach(async () => { for (const service of services.splice(0)) await service.shutdown(); for (const database of databases.splice(0)) database.close() })
  it('leaves unrecognized sampling data intact when a task has no matching sampling state', async () => {
    const { service, scope, database } = fixture()
    const task = service.spawn(scope, { title: 'Mismatched state', prompt: 'run' }, 'mismatch', 'mismatch')
    await settleTick()
    const work = service.activeWorkForChild(task.childSessionId)!
    const header = database.prepare('SELECT document_json FROM agent_tasks WHERE id=?').pluck()
    const originalHeader = header.get(task.id)
    database.prepare('DELETE FROM agent_task_sampling_state WHERE task_id=?').run(task.id)
    database.prepare('INSERT INTO agent_execution_samples(task_id,execution_id,request_id,sample_json,sample_position) VALUES(?,?,?,?,?)')
      .run(task.id, task.executions[0]!.id, 'unrecognized', '{"future":true}', 0)
    expect(() => service.observe(work, { requestId: 'new', kind: 'answer', phase: 'started' })).toThrow('agent_task_sampling_state_invalid')
    expect(header.get(task.id)).toBe(originalHeader)
    expect(database.prepare('SELECT sample_json FROM agent_execution_samples WHERE task_id=?').pluck().get(task.id)).toBe('{"future":true}')
  })

  it('lists normalized public usage without expanding the sample journal and follows removed samples', async () => {
    const { service, scope, store, database } = fixture()
    const task = service.spawn(scope, { title: 'Public usage', prompt: 'run' }, 'public', 'public')
    await settleTick()
    const work = service.activeWorkForChild(task.childSessionId)!
    for (const [i, tokens] of [3, 5, 7].entries()) service.observe(work, { kind: 'answer', phase: 'finished', requestId: String(i), usage: { totalTokens: tokens } })
    const journal = vi.spyOn(taskSamples, 'readTaskSamples')
    try {
      expect(service.list('root')[0]!.executions[0]!.usage?.totalTokens).toBe(15)
      expect(journal).not.toHaveBeenCalled()
      expect(store.get(task.id)?.samples).toHaveLength(3)
      expect(journal).toHaveBeenCalled()
      database.prepare('DELETE FROM agent_execution_samples WHERE task_id=? AND request_id=?').run(task.id, '0')
      expect(service.list('root')[0]!.executions[0]!.usage?.totalTokens).toBe(12)
      const removed = store.update(task.id, current => ({ ...current, samples: [] }))
      expect(removed.executions[0]!.usage).toBeUndefined()
      expect(service.list('root')[0]!.executions[0]!.usage).toBeUndefined()
      expect(store.get(task.id)?.samples).toEqual([])
    } finally { journal.mockRestore() }
  })

  it('preserves task extension fields, replaces one sample and rebuilds missing usage totals', async () => {
    const { service, scope, database, store } = fixture()
    const task = service.spawn(scope, { title: 'Sample journal', prompt: 'sample' }, 'sample', 'sample')
    await settleTick()
    const work = service.activeWorkForChild(task.childSessionId)!
    const executionId = task.executions[0]!.id
    const raw = database.prepare('SELECT document_json FROM agent_tasks WHERE id=?').pluck()
    store.update(task.id, current => ({ ...current, futureTaskField: { untouched: true },
      samples: [{ executionId, requestId: 'old', kind: 'answer', finished: true,
        usage: { totalTokens: 3, futureUsageField: 'keep' }, futureSampleField: 'keep' }] }))
    database.prepare('UPDATE agent_execution_samples SET usage_final=0 WHERE task_id=? AND request_id=?').run(task.id, 'old')
    const observe = (requestId: string, totalTokens: number) => service.observe(work, { requestId, kind: 'answer', phase: 'finished', usage: { totalTokens } })
    observe('new', 5)
    const envelope = raw.get(task.id)
    expect(store.get(task.id)?.executions[0]).toMatchObject({ usage: { totalTokens: 8 }, usageIncomplete: true })
    observe('old', 4)
    const beforeDuplicate = store.get(task.id)!
    observe('old', 4)
    service.observe(work, { requestId: 'old', kind: 'answer', phase: 'usage', usageFinal: false, usage: { totalTokens: 1 } })
    expect(store.get(task.id)!.revision).toBe(beforeDuplicate.revision)
    for (let index = 0; index < 100; index++) observe('more-' + index, 1)
    expect(raw.get(task.id)).toBe(envelope)
    database.prepare('DELETE FROM agent_task_usage_totals WHERE task_id=?').run(task.id)
    const reopened = new AgentTaskStore(() => database).get(task.id)!
    expect(reopened).toMatchObject({ futureTaskField: { untouched: true }, executions: [{ usage: { totalTokens: 109 }, usageIncomplete: false }] })
    expect(reopened.samples).toHaveLength(102)
    expect(reopened.samples[0]).toMatchObject({ requestId: 'old', futureSampleField: 'keep', usage: { totalTokens: 4, futureUsageField: 'keep' } })
    expect(reopened.samples[1]?.requestId).toBe('new')
    observe('more-0', 10)
    expect(store.get(task.id)?.executions[0]?.usage?.totalTokens).toBe(118)
    const external = JSON.parse(raw.get(task.id) as string)
    external.futureEnvelopeField = true
    external.title = 'Changed through another writer'
    database.prepare('UPDATE agent_tasks SET document_json=? WHERE id=?').run(JSON.stringify(external), task.id)
    observe('another', 1)
    expect(store.get(task.id)?.title).toBe('Changed through another writer')
    store.update(task.id, row => ({ ...row, title: 'Normal lifecycle write' }))
    expect(JSON.parse(raw.get(task.id) as string).futureEnvelopeField).toBe(true)
  })

  it('coordinates interleaved SQLite connections and rolls a failed sample back atomically', () => {
    const seed = fixture()
    const task = seed.service.spawn(seed.scope, { title: 'Concurrent sample', prompt: 'Context' }, 'concurrent', 'concurrent')
    const document = seed.store.get(task.id)!
    const baseDir = path.resolve('.tmp/test-artifacts/agent-sampling')
    mkdirSync(baseDir, { recursive: true })
    const dir = mkdtempSync(path.join(baseDir, 'connections-'))
    const file = path.join(dir, 'samples.db')
    const db = new Database(file), peer = new Database(file)
    try {
      db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('root')")
      const a = new AgentTaskStore(() => db), b = new AgentTaskStore(() => peer)
      a.initialize()
      a.insert(document)
      const execution = document.executions[0]!.id
      const key = {}
      const sample = { requestId: 'request', kind: 'answer' as const, phase: 'finished' as const, usage: { totalTokens: 4 } }
      a.observeSample(key, task.id, execution, sample, 100)
      b.update(task.id, current => ({ ...current, title: 'Peer change' }))
      const previous = b.get(task.id)!
      db.exec("CREATE TEMP TRIGGER fail_sample BEFORE UPDATE ON agent_task_sampling_state BEGIN SELECT RAISE(ABORT,'sample rollback'); END;")
      expect(() => a.observeSample(key, task.id, execution, { ...sample, requestId: 'next' }, 101)).toThrow(/sample rollback/)
      expect(b.get(task.id)).toEqual(previous)
      db.exec('DROP TRIGGER fail_sample')
      const next = a.observeSample(key, task.id, execution, { ...sample, requestId: 'next' }, 102)
      expect(next).toMatchObject({ title: 'Peer change', revision: previous.revision + 1, executions: [{ usage: { totalTokens: 8 } }] })
      expect(b.get(task.id)?.samples).toHaveLength(2)
    } finally {
      peer.close()
      db.close()
      rmSync(file, { force: true })
      rmdirSync(dir)
    }
  })

  it('delivers messages only to the observed running execution and retains them until Core acceptance', async () => {
    const { service, scope, pending, store } = fixture()
    const task = service.spawn(scope, { title: 'Review', prompt: 'Review code' }, 'message-task', 'message-task')
    await settleTick()
    const execution = task.executions[0]!, notify = vi.fn(), detach = service.subscribeMessages(task.childSessionId, notify)
    const receipt = service.sendMessage('root', task.id, execution.id, 'message-one', 'Inspect the new API too')
    expect(receipt.receipt).toBe('queued'); expect(notify).toHaveBeenCalledOnce()
    expect(() => service.sendMessage('foreign', task.id, execution.id, 'foreign', 'No')).toThrow('missing')
    expect(() => service.sendMessage('root', task.id, 'stale-execution', 'stale', 'No')).toThrow('not_active')
    const inputs = service.receiveMessages(task.childSessionId)
    expect(inputs).toHaveLength(1); expect(inputs[0]!.message).toEqual([{ type: 'text', text: expect.stringContaining('not new user authorization') }])
    expect(service.receiveMessages(task.childSessionId)).toEqual(inputs)
    service.acceptMessage(task.childSessionId, receipt.message_id)
    expect(service.receiveMessages(task.childSessionId)).toEqual([])
    expect(service.sendMessage('root', task.id, execution.id, 'message-one', 'Inspect the new API too').receipt).toBe('accepted')
    expect(store.get(task.id)?.authorization.content).toBe('Review')
    pending.get(execution.id)!({ status: 'completed' }); await settleTick()
    expect(() => service.sendMessage('root', task.id, execution.id, 'late', 'No')).toThrow('not_active')
    detach()
  })
  it('distinguishes failure before sampling from a model response with missing usage', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick()
    pending.get(task.executions[0].id)!({ status: 'failed', error: 'provider_not_configured' })
    await settleTick()
    expect(service.get('root', task.id).executions[0]).toMatchObject({ usageIncomplete: false })
    expect(service.get('root', task.id).executions[0].usage).toBeUndefined()
    const next = service.followup('root', task.id, 'retry', 'Retry')
    await settleTick()
    const work = service.activeWorkForChild(task.childSessionId)!
    service.observe(work, { requestId: 'model-request', kind: 'answer', phase: 'started' })
    service.observe(work, { requestId: 'model-request', kind: 'answer', phase: 'finished' })
    pending.get(next.executions[1].id)!({ status: 'completed', result: 'No usage supplied' })
    await settleTick()
    expect(service.get('root', task.id).executions[1]).toMatchObject({ usageIncomplete: true })
    expect(service.get('root', task.id).executions[1].usage).toBeUndefined()
  })

  it('settles cumulative usage including reasoning and cache-write details without double-counting into totalTokens', async () => {
    const { service, scope, pending, database, store } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick()
    const work = service.activeWorkForChild(task.childSessionId)!
    service.observe(work, {
      requestId: 'sample-1',
      kind: 'answer',
      phase: 'usage',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cachedInputTokens: 80,
        cacheWriteInputTokens: 15,
        reasoningOutputTokens: 12,
        inputTokensScope: 'billing',
      },
    })
    service.observe(work, { requestId: 'sample-1', kind: 'answer', phase: 'finished' })
    service.observe(work, {
      requestId: 'sample-2',
      kind: 'answer',
      phase: 'finished',
      usage: {
        inputTokens: 50,
        outputTokens: 10,
        cachedInputTokens: 0,
        reasoningOutputTokens: 4,
        inputTokensScope: 'request_input',
      },
    })
    pending.get(task.executions[0].id)!({ status: 'completed', result: 'Kept' })
    await settleTick()
    const restored = fixture(database).service.get('root', task.id)
    expect(restored.executions[0]).toMatchObject({
      status: 'completed',
      result: 'Kept',
      usageIncomplete: false,
      usage: {
        inputTokens: 150,
        outputTokens: 30,
        totalTokens: 180,
        cachedInputTokens: 80,
        cacheWriteInputTokens: 15,
        reasoningOutputTokens: 16,
      },
    })
    expect(store.get(task.id)?.samples[0].usage?.inputTokensScope).toBe('billing')

    // When optional detail buckets are absent on every sample, they stay undefined rather than 0.
    const follow = service.followup('root', task.id, 'follow-minimal', 'Second')
    await settleTick()
    const followWork = service.activeWorkForChild(task.childSessionId)!
    service.observe(followWork, {
      requestId: 'sample-3',
      kind: 'answer',
      phase: 'finished',
      usage: { inputTokens: 30, outputTokens: 5, totalTokens: 35 },
    })
    pending.get(follow.executions[1]!.id)!({ status: 'completed', result: 'Minimal' })
    await settleTick()
    const minimalUsage = service.get('root', task.id).executions[1]!.usage
    expect(minimalUsage).toEqual({ inputTokens: 30, outputTokens: 5, totalTokens: 35 })
    expect(minimalUsage?.cachedInputTokens).toBeUndefined()
    expect(minimalUsage?.cacheWriteInputTokens).toBeUndefined()
    expect(minimalUsage?.reasoningOutputTokens).toBeUndefined()
  })
  it('reports an explicitly resumed failed task as scheduled instead of a paused queue', async () => {
    const { service, scope, pending, changed } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick()
    pending.get(task.executions[0]!.id)!({ status: 'failed', result: 'Preserved', error: 'temporary failure' })
    await settleTick(); changed.mockClear()
    const next = service.followup('root', task.id, 'followup', 'Continue')
    expect(next.queuePaused).toBe(false)
    expect(changed.mock.calls.every(([snapshot]) => snapshot.queuePaused === false)).toBe(true)
    await settleTick()
    expect(service.get('root', task.id).executions[1]?.status).toBe('running')
    expect(service.get('root', task.id).executions[0]?.result).toBe('Preserved')
  })
  it('delivers result context only after an accepted sample and omits rewound user sources', async () => {
    const { service, scope, pending, validate } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'Inspect' }, 'a', 'a')
    await settleTick()
    const identityContext = captureAgentTaskIdentityContext(service, service.activeWorkForChild(task.childSessionId)!, {
      sessionId: task.childSessionId, provider: 'deepseek',
    })
    expect(identityContext[0]?.id).toBe(`agent-identity:${task.id}`)
    expect(identityContext[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('without an opening preamble or intermediate progress notes'),
    })
    expect(JSON.stringify(identityContext)).not.toContain(task.executions[0]!.id)
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'Retained result' })
    await settleTick()
    const first = captureAgentTaskResultContext(service, 'root', 'first')
    expect(first.context).toHaveLength(1)
    expect(captureAgentTaskResultContext(service, 'root', 'retry').context).toHaveLength(1)
    validate.mockImplementation(() => { throw new Error('agent_task_user_source_changed') })
    expect(captureAgentTaskResultContext(service, 'root', 'rewound').context).toHaveLength(0)
    expect(service.get('root', task.id).executions[0]?.result).toBe('Retained result')
    validate.mockReset()
    first.acceptFirstAnswerSample(); first.acceptFirstAnswerSample()
    expect(captureAgentTaskResultContext(service, 'root', 'later').context).toHaveLength(0)

    const followed = service.followup('root', task.id, 'followup-cache-check', 'Second assignment')
    await settleTick()
    const followupIdentityContext = captureAgentTaskIdentityContext(service, service.activeWorkForChild(task.childSessionId)!, {
      sessionId: task.childSessionId, provider: 'deepseek',
    })
    expect(followupIdentityContext).toEqual(identityContext)
    pending.get(followed.executions[1]!.id)!({ status: 'completed', result: 'Second result' })
    await settleTick()
  })
  it('retires only the work a replaced turn started and leaves earlier turns running', async () => {
    const { service, scope } = fixture()
    const replaced = issueAgentTaskScope({ parentSessionId: 'root', rootSessionId: 'root', parentTurnId: 'replaced-turn',
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 }, settings: { provider: 'deepseek', thinkingTier: 'off' }, assertCurrent: () => {} })
    const kept = service.spawn(scope, { title: 'Earlier', prompt: 'Keep going' }, 'kept', 'kept')
    const retired = service.spawn(replaced, { title: 'Replaced', prompt: 'Stop me' }, 'retired', 'retired')
    await settleTick()
    await service.revokeTurns('root', ['replaced-turn'])
    expect(service.get('root', retired.id).executions[0]?.status).toBe('cancelled')
    expect(service.get('root', kept.id).executions[0]?.status).toBe('running')
  })
  it('stops queued work with an interrupted task and preserves its instructions', async () => {
    const { service, scope } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick(); service.followup('root', task.id, 'second', 'Retained next step')
    await service.interrupt('root', task.id, task.executions[0]!.id)
    const result = service.get('root', task.id)
    expect(result.executions.map(execution => execution.status)).toEqual(['cancelled', 'cancelled'])
    expect(result.executions[1]?.prompt).toBe('Retained next step')
  })
  it('continues a paused queue without duplicating its queued request', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick(); service.followup('root', task.id, 'second', 'Next step')
    pending.get(task.executions[0]!.id)!({ status: 'failed', error: 'temporary failure' })
    await settleTick()
    expect(service.get('root', task.id).queuePaused).toBe(true)
    service.continue('root', task.id, 'user-resume')
    await settleTick()
    expect(service.continue('root', task.id, 'user-resume').executions).toHaveLength(2)
    expect(service.get('root', task.id).executions[1]?.status).toBe('running')
  })
  it('publishes once, runs siblings independently, and returns their retained results', async () => {
    const { service, scope, pending } = fixture()
    const a = service.spawn(scope, { title: 'A', prompt: 'Inspect A' }, 'call-a', 'a')
    const b = service.spawn(scope, { title: 'B', prompt: 'Inspect B' }, 'call-b', 'b')
    expect(service.spawn(scope, { title: 'A', prompt: 'Inspect A' }, 'call-a', 'a').id).toBe(a.id)
    expect(() => service.spawn(scope, { title: 'Other', prompt: 'Different' }, 'call-a', 'a')).toThrow('agent_task_spawn_replay_diverged')
    await settleTick()
    expect(pending.size).toBe(2)
    const wait = service.wait('root', a.id, undefined, 1000, new AbortController().signal)
    pending.get(a.executions[0]!.id)!({ status: 'completed', result: 'A result' })
    expect((await wait).task.executions[0]).toMatchObject({ status: 'completed', result: 'A result' })
    expect(service.get('root', b.id).executions[0]?.status).toBe('running')
    expect(() => service.get('foreign', a.id)).toThrow('agent_task_missing')
  })
  it('wait cancellation and timeout do not cancel a child; exact interruption preserves output', async () => {
    const { service, scope } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'Inspect A' }, 'a', 'a')
    await settleTick()
    expect((await service.wait('root', task.id, undefined, 0, new AbortController().signal)).timedOut).toBe(true)
    const controller = new AbortController(), waiting = service.wait('root', task.id, undefined, 1000, controller.signal)
    controller.abort(new Error('stop waiting'))
    await expect(waiting).rejects.toThrow('stop waiting')
    expect(service.get('root', task.id).executions[0]?.status).toBe('running')
    const stopped = await service.interrupt('root', task.id, task.executions[0]!.id)
    expect(stopped.executions[0]).toMatchObject({ status: 'cancelled', result: 'partial' })
  })
  it('queues followups, preserves previous execution, and ignores a stale stop target', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'First' }, 'a', 'a')
    await settleTick()
    const followed = service.followup('root', task.id, 'follow', 'Second')
    expect(followed.executions[1]?.status).toBe('queued')
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'first result' })
    await settleTick(); await settleTick()
    await service.interrupt('root', task.id, task.executions[0]!.id)
    expect(service.get('root', task.id).executions.map(execution => execution.status)).toEqual(['completed', 'running'])
    expect(service.followup('root', task.id, 'follow', 'Second').executions).toHaveLength(2)
  })
  it('restores unfinished work as interrupted without replay and preserves completed history', async () => {
    const old = fixture()
    const task = old.service.spawn(old.scope, { title: 'A', prompt: 'Inspect' }, 'a', 'a')
    await settleTick()
    const other = old.service.spawn(old.scope, { title: 'B', prompt: 'Done' }, 'b', 'b')
    await settleTick()
    old.pending.get(other.executions[0]!.id)!({ status: 'completed', result: 'kept' })
    await settleTick()
    const fresh = fixture(old.database)
    const rows = fresh.service.list('root')
    expect(rows.find(row => row.id === task.id)?.executions[0]?.status).toBe('interrupted')
    expect(rows.find(row => row.id === other.id)?.executions[0]?.result).toBe('kept')
    expect(fresh.pending.size).toBe(0)
  })
  it('acknowledges only scoped result references and retains their readable result', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'A', prompt: 'Inspect' }, 'a', 'a')
    await settleTick()
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'kept' })
    await settleTick()
    const entries = service.pendingResults('root')
    expect(entries).toHaveLength(1)
    service.acknowledgeResults('root', entries.map(entry => ({ taskId: entry.task.id, executionId: entry.executionId })), 'parent-next')
    expect(service.pendingResults('root')).toEqual([])
    expect(service.get('root', task.id).executions[0]?.result).toBe('kept')
  })

  it('recovers and projects readable siblings while retaining unreadable agent task bytes', async () => {
    const previous = fixture()
    const healthy = previous.service.spawn(previous.scope, { title: 'Healthy', prompt: 'Inspect' }, 'healthy', 'healthy')
    const broken = previous.service.spawn(previous.scope, { title: 'Broken', prompt: 'Inspect' }, 'broken', 'broken')
    await settleTick()
    previous.pending.get(broken.executions[0]!.id)!({ status: 'completed' })
    await settleTick()
    previous.database.prepare('UPDATE agent_tasks SET document_json = ? WHERE id = ?').run('{broken', broken.id)

    const reopened = fixture(previous.database)
    expect(reopened.service.list('root')).toMatchObject([{ id: healthy.id, executions: [{ status: 'interrupted' }] }])
    const notice = captureAgentTaskResultContext(reopened.service, 'root', 'next')
    expect(notice.context).toHaveLength(1)
    notice.acceptFirstAnswerSample()
    expect(reopened.service.pendingResults('root')).toEqual([])
    expect(() => reopened.service.get('root', broken.id)).toThrow()
    expect(reopened.database.prepare('SELECT document_json FROM agent_tasks WHERE id = ?').get(broken.id))
      .toEqual({ document_json: '{broken' })
  })

  it('revokes only the rewound follow-up execution (T2) while preserving the earlier spawn execution (T1)', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'Multi-turn child', prompt: 'Turn 1 work' }, 'spawn-1', 'call-1')
    await settleTick()
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'Turn 1 kept result' })
    await settleTick()

    const turn2Scope = issueAgentTaskScope({
      parentSessionId: 'root', rootSessionId: 'root', parentTurnId: 'turn-2',
      authorization: { sessionId: 'root', messageId: 'user-2', content: 'Follow up', timestamp: 2 },
      settings: { provider: 'deepseek', thinkingTier: 'off' }, assertCurrent: () => {},
    })
    const followed = service.followup('root', task.id, 'follow-turn-2', 'Turn 2 work', {
      scope: turn2Scope, callId: 'call-2',
    })
    await settleTick()
    expect(followed.executions).toHaveLength(2)

    await service.revokeTurns('root', ['turn-2'])
    await settleTick()

    const modelView = service.getForModel('root', task.id)
    expect(modelView.executions).toHaveLength(1)
    expect(modelView.executions[0]).toMatchObject({ id: task.executions[0]!.id, status: 'completed', result: 'Turn 1 kept result' })
    expect(service.pendingResults('root').map(entry => entry.executionId)).toEqual([task.executions[0]!.id])
    expect(service.get('root', task.id).executions[1]?.status).toBe('cancelled')
  })

  it('revokes post-steering tasks via archivedToolCallIds even when parentTurnId stays active, and hides rewound tasks from model tools', async () => {
    const { service, scope } = fixture()
    const preSteering = service.spawn(scope, { title: 'Pre-steer', prompt: 'Keep' }, 'req-pre', 'call-pre')
    const postSteering = service.spawn(scope, { title: 'Post-steer', prompt: 'Retire' }, 'req-post', 'call-post')
    await settleTick()

    await service.revokeTurns('root', [], { archivedToolCallIds: ['call-post'] })
    await settleTick()

    expect(service.listForModel('root').map(item => item.id)).toEqual([preSteering.id])
    expect(() => service.getForModel('root', postSteering.id)).toThrow('agent_task_missing')
    expect(service.get('root', postSteering.id).executions[0]?.status).toBe('cancelled')
  })

  it('re-offers pending result delivery when only the consuming turn is rewound, and restores receipt on undo', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'Child', prompt: 'Inspect' }, 'spawn', 'call')
    await settleTick()
    pending.get(task.executions[0]!.id)!({ status: 'completed', result: 'Report payload' })
    await settleTick()

    const activeTurns = new Set(['parent-turn', 'consumer-turn'])
    const lease = captureAgentTaskResultContext(service, 'root', 'consumer-turn', (turnId) => activeTurns.has(turnId))
    expect(lease.context).toHaveLength(1)
    lease.verifyBeforeAnswerSample()
    expect(service.pendingResults('root', (turnId) => activeTurns.has(turnId))).toHaveLength(1)
    lease.commitFirstAnswerSample()
    expect(service.pendingResults('root', (turnId) => activeTurns.has(turnId))).toHaveLength(0)

    // Rewind only consumer-turn while parent-turn remains active.
    activeTurns.delete('consumer-turn')
    expect(service.pendingResults('root', (turnId) => activeTurns.has(turnId))).toHaveLength(1)

    // Undo rewind restores consumer-turn and its original receipt.
    activeTurns.add('consumer-turn')
    expect(service.pendingResults('root', (turnId) => activeTurns.has(turnId))).toHaveLength(0)
  })

  it('isolates an unreadable sibling row during revokeTurns while still cancelling healthy target tasks', async () => {
    const { service, scope, database, onError } = fixture()
    const broken = service.spawn(scope, { title: 'Broken', prompt: 'Corrupt' }, 'broken', 'call-broken')
    const healthy = service.spawn(scope, { title: 'Healthy', prompt: 'Cancel me' }, 'healthy', 'call-healthy')
    await settleTick()
    database.prepare('UPDATE agent_tasks SET document_json = ? WHERE id = ?').run('{corrupt', broken.id)

    await service.revokeTurns('root', ['parent-turn'])
    await settleTick()

    expect(service.get('root', healthy.id).executions[0]?.status).toBe('cancelled')
    expect(onError).toHaveBeenCalled()
    expect(database.prepare('SELECT document_json FROM agent_tasks WHERE id = ?').get(broken.id))
      .toEqual({ document_json: '{corrupt' })
  })

  it('wakes wait early on steering, marks non-final usage incomplete, ref-counts waiting tickets, and excludes queuePaused from drainChildren', async () => {
    const { service, scope, pending } = fixture()
    const task = service.spawn(scope, { title: 'Steerable', prompt: 'Long work' }, 'steer-1', 'call-steer')
    await settleTick()

    let triggerSteer!: () => void
    const steeredWait = service.wait('root', task.id, undefined, 10_000, new AbortController().signal, {
      modelVisibleOnly: true,
      subscribeSteering: (listener) => { triggerSteer = listener; return () => {} },
    })
    triggerSteer()
    expect(await steeredWait).toMatchObject({ timedOut: false, steered: true })
    expect(service.get('root', task.id).executions[0]?.status).toBe('running')

    // Parallel waiting(work, 'children') ref-counts tickets without clearing early.
    const work = service.activeWorkForChild(task.childSessionId)!
    service.waiting(work, 'children')
    service.waiting(work, 'children')
    expect(service.get('root', task.id).executions[0]?.waitReason).toBe('children')
    service.waiting(work)
    expect(service.get('root', task.id).executions[0]?.waitReason).toBe('children')
    service.waiting(work)
    expect(service.get('root', task.id).executions[0]?.waitReason).toBeUndefined()

    // Non-final usage marks usageIncomplete: true.
    service.observe(work, {
      requestId: 'stream-disconnect',
      kind: 'answer',
      phase: 'finished',
      usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 },
      usageFinal: false,
    })
    service.followup('root', task.id, 'queued-after-fail', 'Do next')
    pending.get(task.executions[0]!.id)!({ status: 'failed', error: 'stream dropped' })
    await settleTick()

    const settled = service.get('root', task.id)
    expect(settled.executions[0]).toMatchObject({ status: 'failed', usageIncomplete: true })
    expect(settled.queuePaused).toBe(true)
    expect(settled.executions[1]?.status).toBe('queued')
    // queuePaused queued execution must not block activeForGoal or drainChildren.
    const parentTask = service.spawn(scope, { title: 'Drain host', prompt: 'Host' }, 'drain-host', 'call-drain')
    await settleTick()
    const parentWork = service.activeWorkForChild(parentTask.childSessionId)!
    const childScope = issueAgentTaskScope({
      parentSessionId: parentTask.childSessionId, rootSessionId: 'root', parentTurnId: 'child-turn',
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 },
      settings: { provider: 'deepseek', thinkingTier: 'off' }, assertCurrent: () => {},
    })
    const nested = service.spawn(childScope, { title: 'Nested', prompt: 'Fail then pause queue' }, 'nested', 'call-nested')
    await settleTick()
    service.followup('root', nested.id, 'nested-queued', 'Queued behind failed')
    pending.get(nested.executions[0]!.id)!({ status: 'failed', error: 'nested failed' })
    await settleTick()
    expect(service.get('root', nested.id).queuePaused).toBe(true)
    await expect(service.drainChildren(parentTask.childSessionId, parentWork, new AbortController().signal)).resolves.toBeUndefined()
  })
})

describe('stage workflow over native tasks', () => {
  const wfDatabases: Database.Database[] = []
  const wfAgents: AgentTaskService[] = []
  const wfServices: StageWorkflowService[] = []
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  const definition: StageWorkflowDefinition = {
    title: 'Review and summarize',
    nodes: [
      { id: 'a', title: 'Review A', prompt: 'Inspect A', stage: 'Inspect', dependsOn: [] },
      { id: 'b', title: 'Review B', prompt: 'Inspect B', stage: 'Inspect', dependsOn: [] },
      { id: 'join', title: 'Summarize', prompt: 'Summarize retained results', stage: 'Report', dependsOn: ['a', 'b'] },
    ],
  }

  function workflowFixture(databaseInput?: Database.Database, resolveSettings: NativeAgentTaskAdapter['resolveSettings'] = parent => parent.settings) {
    const database = databaseInput ?? new Database(':memory:')
    if (!databaseInput) {
      wfDatabases.push(database)
      database.pragma('foreign_keys = ON')
      database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('root'), ('peer')")
    }
    const taskStore = new AgentTaskStore(() => database), store = new StageWorkflowStore(() => database)
    const runs: { taskId: string; executionId: string; prompt: string }[] = []
    const pending = new Map<string, (result: NativeAgentTaskOutcome) => void>()
    const validate = vi.fn(), onError = vi.fn(), changed = vi.fn()
    let workflows: StageWorkflowService | undefined
    const agents = new AgentTaskService({
      store: taskStore,
      assertSession: () => {},
      changed: task => workflows?.observeAgentTask(task),
      onError,
      adapter: {
        validate: () => {},
        resolveSettings,
        readDetail: task => ({ task, messages: [], hasMore: false }),
        run: async (task, execution, _work, signal) => {
          runs.push({ taskId: task.id, executionId: execution.id, prompt: execution.prompt })
          return await new Promise(resolve => {
            pending.set(execution.id, resolve)
            const stop = () => resolve({ status: 'cancelled', result: 'Retained partial output' })
            if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true })
          })
        },
      },
    })
    workflows = new StageWorkflowService({ store, agents, validate, changed, onError, assertSession: () => {} })
    wfAgents.push(agents); wfServices.push(workflows)
    let parentActive = true
    const scope = issueAgentTaskScope({
      parentSessionId: 'root',
      rootSessionId: 'root',
      parentTurnId: 'turn',
      settings: { provider: 'deepseek', thinkingTier: 'off' },
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review both modules', timestamp: 1 },
      assertCurrent: () => { if (!parentActive) throw new Error('parent_turn_ended') },
    })
    const settle = async (executionId: string, outcome: NativeAgentTaskOutcome = { status: 'completed', result: 'Done' }) => { pending.get(executionId)!(outcome); await tick() }
    return { database, store, taskStore, workflows, agents, runs, pending, scope, settle, validate, onError, changed, endParent: () => { parentActive = false } }
  }

  afterEach(async () => {
    for (const service of wfServices.splice(0)) service.shutdown()
    for (const service of wfAgents.splice(0)) await service.shutdown()
    for (const database of wfDatabases.splice(0)) database.close()
  })

  it('runs ready siblings concurrently, joins exact dependency results after the parent turn ends, and starts once', async () => {
    const f = workflowFixture(), workflow = f.workflows.start(f.scope, definition, 'start', 'call')
    expect(f.workflows.start(f.scope, definition, 'start', 'call').id).toBe(workflow.id)
    expect(() => f.workflows.start(f.scope, { ...definition, title: 'Other' }, 'start', 'call')).toThrow('replay_diverged')
    f.endParent(); await tick()
    expect(f.runs).toHaveLength(2)
    await f.settle(f.runs[0].executionId)
    expect(f.runs).toHaveLength(2)
    await f.settle(f.runs[1].executionId)
    expect(f.runs).toHaveLength(3)
    expect(f.runs[2].prompt).toContain(workflow.id)
    expect(f.runs[2].prompt).toContain('inspect_agent_tasks')
    const waiting = f.workflows.wait('root', workflow.id, 1000, new AbortController().signal)
    await f.settle(f.runs[2].executionId)
    expect((await waiting).workflow.status).toBe('completed')
    expect(f.workflows.get('root', workflow.id).nodes.every(node => node.attempts.length === 1)).toBe(true)
    expect(() => f.workflows.get('peer', workflow.id)).toThrow('missing')
    expect(JSON.stringify(f.workflows.list('root'))).not.toContain('authorization')
    expect(f.onError).not.toHaveBeenCalled()
  })

  it('reuses only a live parent and completed revision for a deliberate rerun; replay does not start more tasks', async () => {
    const f = workflowFixture()
    const started = f.workflows.start(f.scope, definition, 'original', 'call')
    const request = { type: 'rerun' as const, sessionId: 'root', workflowId: started.id, requestId: 'manual', expectedRevision: started.revision }
    await expect(f.workflows.action(request)).rejects.toThrow(/not_completed|revision_changed/u)
    await tick()
    for (let i = 0; i < 3; i++) await f.settle(f.runs[i].executionId)
    const source = f.workflows.get('root', started.id)
    expect(source.status).toBe('completed')
    await expect(f.workflows.action(request)).rejects.toThrow('revision_changed')
    const rerun = { ...request, expectedRevision: source.revision }
    const next = await f.workflows.action(rerun)
    expect(next.id).not.toBe(source.id)
    expect(next.parentTurnId).toBe(source.parentTurnId)
    expect((await f.workflows.action(rerun)).id).toBe(next.id)
    expect(f.workflows.list('root')).toHaveLength(2)
    vi.spyOn(f.agents, 'isConsumerTurnActive').mockReturnValue(false)
    await expect(f.workflows.action({ ...rerun, requestId: 'manual-2' })).rejects.toThrow('parent_unavailable')
    await expect(f.workflows.action({ ...rerun, sessionId: 'peer' })).rejects.toThrow('missing')
  })

  it('interrupts only workflows a replaced turn started and revokes target without decoding unrelated rows', async () => {
    const f = workflowFixture(), workflow = f.workflows.start(f.scope, definition, 'start', 'call')
    await tick()
    f.workflows.revokeTurns('root', ['another-turn'])
    expect(f.workflows.get('root', workflow.id).status).toBe('running')
    f.workflows.revokeTurns('root', ['turn'])
    expect(f.workflows.get('root', workflow.id)).toMatchObject({ status: 'interrupted', error: 'stage_workflow_session_changed' })

    const f2 = workflowFixture(), workflow2 = f2.workflows.start(f2.scope, definition, 'start', 'call')
    f2.database.prepare('INSERT INTO stage_workflows VALUES (?, ?, ?, ?, ?, ?)')
      .run('foreign-broken', 'peer', 'peer', 'other', 0, '{broken')
    f2.workflows.revokeSession('root')
    expect(f2.workflows.get('root', workflow2.id).status).toBe('interrupted')
    expect(f2.onError).not.toHaveBeenCalled()
    expect(f2.database.prepare('SELECT document_json FROM stage_workflows WHERE id = ?').get('foreign-broken'))
      .toEqual({ document_json: '{broken' })
  })

  it('honors an explicit concurrency limit without an implicit limit on ready nodes', async () => {
    const f = workflowFixture(), limited = f.workflows.start(f.scope, { ...definition, maxConcurrency: 1 }, 'one', 'one')
    await tick(); expect(f.runs).toHaveLength(1)
    await f.settle(f.runs[0].executionId); expect(f.runs).toHaveLength(2)
    await f.settle(f.runs[1].executionId); expect(f.runs).toHaveLength(3)
    await f.settle(f.runs[2].executionId); expect(f.workflows.get('root', limited.id).status).toBe('completed')
    const many = Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: String(i), prompt: 'Independent', dependsOn: [] }))
    f.workflows.start(f.scope, { title: 'All ready', nodes: many }, 'many', 'many')
    await tick(); expect(f.runs).toHaveLength(10)
  })

  it('blocks only descendants of failed nodes and resumes without replaying completed work', async () => {
    const f = workflowFixture(), workflow = f.workflows.start(f.scope, definition, 'start', 'start')
    await tick()
    await f.settle(f.runs[0].executionId, { status: 'failed', error: 'Provider unavailable' })
    expect(f.workflows.get('root', workflow.id).nodes.find(node => node.id === 'join')?.status).toBe('blocked')
    await f.settle(f.runs[1].executionId)
    const failed = f.workflows.get('root', workflow.id)
    expect(failed.status).toBe('failed')
    const firstNotice = captureAgentTaskResultContext(f.agents, 'root', 'consumer-1', () => true, f.workflows)
    const request = { type: 'resume' as const, sessionId: 'root', workflowId: workflow.id, requestId: 'resume' }
    await f.workflows.action(request); await tick(); await f.workflows.action(request)
    expect(f.runs).toHaveLength(3)
    expect(f.runs[2].taskId).toBe(f.runs[0].taskId)
    expect(f.runs[2].prompt).toContain('Inspect uncertain effects')
    await f.settle(f.runs[2].executionId); await f.settle(f.runs[3].executionId)
    const finished = f.workflows.get('root', workflow.id)
    expect(finished.status).toBe('completed')
    expect(finished.nodes.map(node => node.attempts.length)).toEqual([2, 1, 1])
    expect(finished.resultRef).not.toBe(failed.resultRef)
    const events = listSessionInboxEvents(f.database, 'root').filter(event => event.producerFactId === workflow.id)
    expect(events.map(event => JSON.parse(event.payloadJson).resultRef)).toEqual([failed.resultRef, finished.resultRef])
    firstNotice.commitFirstAnswerSample()
    expect(readCommittedConsumerTurnIdsForEvent(f.database, events[0].eventId)).toEqual(['consumer-1'])
    expect(readCommittedConsumerTurnIdsForEvent(f.database, events[1].eventId)).toEqual([])
    const finalNotice = captureAgentTaskResultContext(f.agents, 'root', 'consumer-2', () => true, f.workflows)
    expect(JSON.stringify(finalNotice.context)).toContain(finished.resultRef)
    expect(JSON.stringify(finalNotice.context)).not.toContain(failed.resultRef)
    finalNotice.commitFirstAnswerSample()
    expect(f.workflows.pendingWorkflowResults('root')).toEqual([])
    for (const view of [failed, finished]) {
      const page = readTaskResultPage(f.database, { ref: view.resultRef!, callerSessionId: 'root', callerRootSessionId: 'root' })
      expect(page).toMatchObject({ ok: true, manifest: { result_ref: view.resultRef } })
      expect(page.ok && JSON.parse(page.content).status).toBe(view.status)
    }
  })

  it('retains an unversioned historical result and repairs a stale legacy snapshot on reopening', async () => {
    const f = workflowFixture()
    const workflow = f.workflows.start(f.scope, { title: 'Legacy', nodes: [definition.nodes[0]] }, 'legacy', 'call')
    await tick()
    await f.settle(f.runs[0].executionId, { status: 'failed', error: 'temporarily unavailable' })
    const failed = f.workflows.get('root', workflow.id)
    const legacyRef = `result:workflow:${workflow.id}`
    f.database.prepare('UPDATE async_task_results SET result_ref = ? WHERE result_ref = ?').run(legacyRef, failed.resultRef)
    const removeRef = f.database.prepare("UPDATE stage_workflows SET document_json=json_remove(document_json, '$.resultRef') WHERE id=?")
    removeRef.run(workflow.id)
    const legacy = workflowFixture(f.database)
    expect(legacy.workflows.get('root', workflow.id)).toMatchObject({ status: 'failed', resultRef: legacyRef, revision: failed.revision })
    await legacy.workflows.action({ type: 'resume', workflowId: workflow.id, sessionId: 'root', requestId: 'continue' })
    await tick()
    await legacy.settle(legacy.runs[0].executionId)
    const complete = legacy.workflows.get('root', workflow.id)
    f.database.prepare('DELETE FROM async_task_results WHERE result_ref = ?').run(complete.resultRef)
    removeRef.run(workflow.id)
    const restored = workflowFixture(f.database).workflows.get('root', workflow.id)
    for (const [ref, status] of [[legacyRef, 'failed'], [restored.resultRef!, 'completed']]) {
      const page = readTaskResultPage(f.database, { ref, callerRootSessionId: 'root', callerSessionId: 'root' })
      expect(page.ok && JSON.parse(page.content).status).toBe(status)
    }
  })

  it('resumes and reruns stored control nodes without exposing the retired profiles to new workflows', async () => {
    const config = vi.spyOn(configStore, 'loadConfig').mockReturnValue({
      subagentProfiles: { version: 1, revision: 0, profiles: [] },
    } as ReturnType<typeof configStore.loadConfig>)
    try {
      const old = workflowFixture()
      const graph = { title: 'Legacy control', nodes: [
        { ...definition.nodes[0], profileId: 'browser-operator' },
        { ...definition.nodes[1], profileId: 'desktop-operator' },
      ] }
      const scope = issueAgentTaskScope({ ...resolveAgentTaskScope(old.scope), settings: {
        provider: 'google', model: 'gemini-4-hydrogen', thinkingTier: 'high',
        allowedTools: ['browser', 'observe', 'act', 'file_write', 'run_command'], mcpServerIds: ['hbs.browser.headless', 'private'],
      } })
      const original = old.workflows.start(scope, graph, 'original', 'call')
      expect(original).not.toHaveProperty('profileSource')
      old.workflows.shutdown()
      await old.agents.shutdown()
      old.database.prepare("UPDATE stage_workflows SET document_json=json_remove(document_json, '$.profileSource') WHERE id=?").run(original.id)
      const restored = workflowFixture(old.database, resolveNativeAgentTaskSettings)
      expect(restored.workflows.get('root', original.id).status).toBe('interrupted')
      expect(restored.runs).toHaveLength(0)
      await restored.workflows.action({ type: 'resume', sessionId: 'root', workflowId: original.id, requestId: 'resume' })
      await tick()
      const settings = restored.runs.map(run => restored.taskStore.get(run.taskId)!.settings)
      expect(settings).toEqual([
        { provider: 'google', model: 'gemini-4-hydrogen', thinkingTier: 'high', allowedTools: ['browser'], mcpServerIds: ['hbs.browser.headless'] },
        { provider: 'google', model: 'gemini-4-hydrogen', thinkingTier: 'high', allowedTools: ['observe', 'act'], mcpServerIds: [] },
      ])
      for (const run of restored.runs) await restored.settle(run.executionId)
      const finished = restored.workflows.get('root', original.id)
      expect(finished.definition).toEqual(graph)
      const rerun = await restored.workflows.action({ type: 'rerun', sessionId: 'root', workflowId: original.id, requestId: 'again', expectedRevision: finished.revision })
      await tick()
      expect(restored.workflows.get('root', rerun.id).nodes.map(node => node.status)).toEqual(['running', 'running'])
      const fresh = restored.workflows.start(restored.scope, graph, 'new', 'call')
      await tick()
      expect(restored.workflows.get('root', fresh.id).nodes.map(node => node.error)).toEqual([
        'agent_task_native_profile_unavailable', 'agent_task_native_profile_unavailable',
      ])
      const named = { id: 'browser-operator', name: 'Custom', description: 'Review', enabled: true, personaId: 'master' }
      config.mockReturnValue({ subagentProfiles: { version: 1, revision: 1, profiles: [
        named, { ...named, id: 'desktop-operator', enabled: false },
      ] } } as ReturnType<typeof configStore.loadConfig>)
      const parent = { ...resolveAgentTaskScope(scope), legacyWorkflow: true }
      expect(resolveNativeAgentTaskSettings(parent, named.id).subagent).toEqual(named)
      expect(() => resolveNativeAgentTaskSettings(parent, 'desktop-operator')).toThrow('agent_task_native_profile_unavailable')
      expect(() => resolveNativeAgentTaskSettings(parent, 'missing')).toThrow('agent_task_native_profile_unavailable')
    } finally { config.mockRestore() }
  })

  it('pauses admission, cancels exact executions, and restores confirmed results on restart', async () => {
    const f = workflowFixture(), workflow = f.workflows.start(f.scope, definition, 'start', 'start')
    await tick()
    await f.workflows.action({ type: 'pause', sessionId: 'root', workflowId: workflow.id, requestId: 'pause' })
    await f.settle(f.runs[0].executionId); await f.settle(f.runs[1].executionId)
    expect(f.runs).toHaveLength(2)
    expect((await f.workflows.wait('root', workflow.id, 1000, new AbortController().signal)).workflow.status).toBe('paused')
    await f.workflows.action({ type: 'resume', sessionId: 'root', workflowId: workflow.id, requestId: 'resume' }); await tick()
    expect(f.runs).toHaveLength(3)

    const fc = workflowFixture(), wc = fc.workflows.start(fc.scope, definition, 'start', 'start')
    await tick()
    const signal = new AbortController(), waiting = fc.workflows.wait('root', wc.id, 1000, signal.signal)
    signal.abort(new Error('leave wait')); await expect(waiting).rejects.toThrow('leave wait')
    expect((await fc.workflows.wait('root', wc.id, 0, new AbortController().signal)).timedOut).toBe(true)
    const cancelled = await fc.workflows.action({ type: 'cancel', sessionId: 'root', workflowId: wc.id, requestId: 'stop' })
    expect(cancelled.status).toBe('cancelled')
    expect(fc.agents.list('root').every(task => task.executions[0]?.status === 'cancelled' && task.executions[0].result === 'Retained partial output')).toBe(true)
    expect(fc.runs).toHaveLength(2)

    const old = workflowFixture(), wo = old.workflows.start(old.scope, definition, 'start', 'start')
    await tick(); await old.settle(old.runs[0].executionId)
    old.workflows.shutdown(); await old.agents.shutdown()
    old.store.update(wo.id, current => ({ ...current, status: 'running' }))
    const fresh = workflowFixture(old.database), restored = fresh.workflows.get('root', wo.id)
    expect(restored.status).toBe('interrupted')
    expect(restored.nodes[0].status).toBe('completed')
    await tick(); expect(fresh.runs).toHaveLength(0)
    await fresh.workflows.action({ type: 'resume', sessionId: 'root', workflowId: wo.id, requestId: 'resume' }); await tick()
    expect(fresh.runs).toHaveLength(1)
    expect(fresh.runs[0].taskId).toBe(old.runs[1].taskId)
  })

  it('rechecks Host authority, preserves future data, rejects invalid graphs, and converges half-applied cancels', async () => {
    const f = workflowFixture(), workflow = f.workflows.start(f.scope, definition, 'start', 'start')
    await tick(); f.validate.mockImplementation(() => { throw new Error('original_user_source_removed') })
    await f.settle(f.runs[0].executionId); await f.settle(f.runs[1].executionId)
    expect(f.runs).toHaveLength(2)
    expect(f.workflows.get('root', workflow.id)).toMatchObject({ status: 'paused', error: 'original_user_source_removed' })
    const withExtension = JSON.stringify({ ...f.store.get(workflow.id), futureAuthority: { retained: true } })
    f.database.prepare('UPDATE stage_workflows SET document_json = ? WHERE id = ?').run(withExtension, workflow.id)
    const updatedWithExtension = f.store.update(workflow.id, current => ({ ...current, error: 'updated' }))
    expect((updatedWithExtension as unknown as Record<string, unknown>).futureAuthority).toEqual({ retained: true })
    const futureMajor = JSON.stringify({ ...f.store.get(workflow.id), version: 2, futureAuthority: { retained: true } })
    f.database.prepare('UPDATE stage_workflows SET document_json = ? WHERE id = ?').run(futureMajor, workflow.id)
    expect(() => f.store.update(workflow.id, current => ({ ...current, error: 'overwritten' }))).toThrow('storage_unsupported')
    expect(f.database.prepare('SELECT document_json FROM stage_workflows WHERE id = ?').get(workflow.id)).toEqual({ document_json: futureMajor })
    f.database.prepare('UPDATE stage_workflows SET document_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(futureMajor), version: 1, futureAuthority: undefined }), workflow.id)

    const invalid = workflowFixture()
    for (const dependencies of [['a'], ['missing']]) expect(() => invalid.workflows.start(invalid.scope,
      { title: 'Invalid', nodes: [{ id: 'a', title: 'A', prompt: 'A', dependsOn: dependencies }] }, 'bad', 'bad')).toThrow('dependency')
    expect(() => invalid.workflows.start(invalid.scope, { title: 'Cycle', nodes: [
      { id: 'a', title: 'A', prompt: 'A', dependsOn: ['b'] }, { id: 'b', title: 'B', prompt: 'B', dependsOn: ['a'] },
    ] }, 'cycle', 'cycle')).toThrow('cycle')
    expect(invalid.agents.list('root')).toHaveLength(0)

    const old = workflowFixture(), crashed = old.workflows.start(old.scope, definition, 'start', 'call-workflow')
    await tick()
    old.workflows.shutdown(); await old.agents.shutdown()
    old.store.update(crashed.id, current => ({
      ...current, status: 'paused', error: 'stage_workflow_stopping',
      receipts: [...current.receipts, { id: 'crash-cancel', action: 'cancel' }],
    }))
    old.database.exec(`
      CREATE TABLE IF NOT EXISTS workflow_action_receipts (
        workflow_id TEXT NOT NULL, request_id TEXT NOT NULL, action TEXT NOT NULL,
        state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (workflow_id, request_id)
      );
      INSERT OR REPLACE INTO workflow_action_receipts VALUES ('${crashed.id}', 'crash-cancel', 'cancel', 'applying', 1);
    `)
    const recovered = workflowFixture(old.database)
    expect(recovered.workflows.get('root', crashed.id)).toMatchObject({ status: 'interrupted', error: 'stage_workflow_stop_unconfirmed' })
    await expect(recovered.workflows.drainForParent('root', new AbortController().signal)).resolves.toBeUndefined()
    const replayed = await recovered.workflows.action({ type: 'cancel', sessionId: 'root', workflowId: crashed.id, requestId: 'crash-cancel' })
    expect(replayed).toMatchObject({ status: 'interrupted', error: 'stage_workflow_stop_unconfirmed' })

    const postSteer = recovered.workflows.start(recovered.scope, definition, 'start-2', 'post-steer-call')
    await tick()
    let steerNow!: () => void
    const waited = recovered.workflows.wait('root', postSteer.id, 10_000, new AbortController().signal, {
      modelVisibleOnly: true,
      subscribeSteering: (listener) => { steerNow = listener; return () => {} },
    })
    steerNow()
    expect(await waited).toMatchObject({ timedOut: false, steered: true })

    recovered.workflows.revokeTurns('root', [], { archivedToolCallIds: ['post-steer-call'] })
    expect(recovered.workflows.get('root', postSteer.id)).toMatchObject({ status: 'interrupted', error: 'stage_workflow_session_changed' })
    expect(recovered.workflows.listForModel('root').some(item => item.id === postSteer.id)).toBe(false)
  })
})

describe('Main-owned delegation authority', () => {
  afterEach(() => vi.restoreAllMocks())

  function taskFixture(authorization: AgentTaskAuthorizationSource): AgentTaskDocument {
    return {
      version: 1,
      id: 'task',
      childSessionId: 'child',
      rootSessionId: 'parent',
      parentSessionId: 'parent',
      parentTurnId: 'turn',
      spawnCallId: 'call',
      title: 'Inspect',
      prompt: 'Inspect',
      provider: 'deepseek',
      createdAt: 1,
      updatedAt: 1,
      revision: 0,
      spawnKey: 'spawn',
      spawnDigest: 'digest',
      settings: { provider: 'deepseek', thinkingTier: 'off' },
      authorization,
      deliveries: [],
      samples: [],
      executions: [{ id: 'execution', requestId: 'request', prompt: 'Inspect', status: 'running', createdAt: 1 }],
    }
  }

  it('rejects copied capabilities and separates cancellation from final observation', () => {
    let active = true
    const assertCurrent = () => { if (!active) throw new Error('retired') }
    const source = { sessionId: 'parent', messageId: 'user', content: 'Inspect only', timestamp: 1 }
    const scope = issueAgentTaskScope({
      parentSessionId: 'parent',
      rootSessionId: 'parent',
      parentTurnId: 'turn',
      authorization: source,
      settings: { provider: 'deepseek', thinkingTier: 'off' },
      assertCurrent,
    })
    expect(() => resolveAgentTaskScope({ ...scope })).toThrow('authority_invalid')
    const task = taskFixture(source)
    const work = issueAgentTaskWork(task, 'execution', assertCurrent)
    expect(() => resolveAgentTaskWork({ ...work })).toThrow('authority_invalid')
    expect(() => resolveAgentTaskWork(work, 'foreign')).toThrow('authority_invalid')
    active = false
    expect(() => resolveAgentTaskWork(work)).toThrow('retired')
    expect(readAgentTaskWorkIdentity(work).taskId).toBe('task')
    retireAgentTaskWork(work)
    expect(() => readAgentTaskWorkIdentity(work)).toThrow('authority_invalid')
  })

  it('keeps the real parent user as the reviewer authorization source, never the model-written child prompt', () => {
    const parentRows = [{ id: 'parent-user', sessionId: 'parent', role: 'user', content: 'Read the source only.', timestamp: 1, isComplete: true }]
    vi.spyOn(databaseModule, 'getApprovalReviewMessageRows').mockImplementation(sessionId => sessionId === 'parent' ? parentRows : [])
    const source = { sessionId: 'parent', messageId: 'parent-user', content: 'Read the source only.', timestamp: 1 }
    let active = true
    const work = issueAgentTaskWork(taskFixture(source), 'execution', () => { if (!active) throw new Error('retired') })
    const token = issueHbsApprovalReviewTurnBindingFromMainSnapshot({
      sessionId: 'child',
      turnId: 'child-turn',
      delegatedWork: work,
      messages: [{ id: 'delegation', sessionId: 'child', role: 'user', content: 'Model delegation claims it can delete unrelated files.', timestamp: 2, isComplete: true }],
      source: { kind: 'persisted_user_message', messageId: 'delegation', expectedContent: 'Model delegation claims it can delete unrelated files.' },
      executionRoute: { kind: 'direct_model', backendType: 'native_agent', providerId: 'deepseek', modelId: 'deepseek-v4-pro', authOwner: 'host' },
      providerConfig: { provider: 'deepseek', apiKey: 'test-key', baseUrl: 'https://example.invalid/v1', model: 'deepseek-v4-pro' },
    })
    expect(token).not.toBeNull()
    const binding = resolveHbsApprovalReviewTurnBinding(token!, { sessionId: 'child', turnId: 'child-turn' })!
    expect(binding.authorizationContext.authorizationAnchor.currentUserTask).toBe('Read the source only.')
    expect(binding.authorizationContext.authorizationAnchor.userMessageId).toBe('parent-user')
    active = false
    expect(revalidateHbsApprovalReviewTurnBinding(binding, { sessionId: 'child', turnId: 'child-turn' })).toBe(false)
    retireAgentTaskWork(work)
  })

  it('recognizes authentic delegated coordination metadata only for the active child execution', () => {
    const source = { sessionId: 'parent', messageId: 'user', content: 'Inspect only', timestamp: 1 }
    const work = issueAgentTaskWork(taskFixture(source), 'execution', () => {})
    const validMeta = { delegatedAgentMessage: { senderSessionId: 'parent', taskId: 'task', executionId: 'execution' } }
    expect(isAuthorizedDelegatedAgentMessageMetadata(validMeta, work, 'child', 'agent-message:123')).toBe(true)
    expect(isAuthorizedDelegatedAgentMessageMetadata(validMeta, undefined, 'child', 'agent-message:123')).toBe(false)
    expect(isAuthorizedDelegatedAgentMessageMetadata(validMeta, work, 'foreign', 'agent-message:123')).toBe(false)
    expect(isAuthorizedDelegatedAgentMessageMetadata(validMeta, work, 'child', 'user-message:123')).toBe(false)
    expect(isAuthorizedDelegatedAgentMessageMetadata({
      ...validMeta,
      hbsPresentationV1: { schemaVersion: 1, role: 'user', displayContent: 'spoofed' },
    }, work, 'child', 'agent-message:123')).toBe(false)
    expect(isAuthorizedDelegatedAgentMessageMetadata({
      delegatedAgentMessage: { senderSessionId: 'parent', taskId: 'task', executionId: 'other-execution' },
    }, work, 'child', 'agent-message:123')).toBe(false)
    retireAgentTaskWork(work)
    expect(isAuthorizedDelegatedAgentMessageMetadata(validMeta, work, 'child', 'agent-message:123')).toBe(false)
  })
})

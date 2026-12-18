// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { createHarnessCore, type HarnessSessionSnapshot, type HarnessMessage, type HarnessTurnSnapshot, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import { createSession, getDb, closeDatabase } from './app-database'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { createHbsHarnessCorePlanningInputTokenEstimator, HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR } from '../../harness/chat/provider-manager-harness-model-adapter'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './hbs-harness-core-session-profile'
import * as history from './hbs-harness-core-session-history-read'

type Configuration = { rounds: number[]; interleaved: number[]; interleavedRounds: number; samples: number; warmup: number; directory: string }
type Sample = { syncMs: number; totalMs: number; changedRows: number }
const configuration = JSON.parse(readFileSync(process.env.HBS_ACTIVE_TURN_CONFIGURATION!, 'utf8')) as Configuration
const totalChanges = () => (getDb().prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes
function seed(id: string, rounds: number): HarnessSessionSnapshot {
  createSession({ id, title: 'Synthetic active-turn benchmark', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
  const messages: HarnessMessage[] = [], turns: HarnessTurnSnapshot[] = []
  for (let index = 0; index < rounds; index++) {
    const user = `${id}-u-${index}`, assistant = `${id}-a-${index}`
    messages.push({ id: user, role: 'user', createdAt: index * 2 + 10, content: [{ type: 'text', text: '请检查这轮的工作。'.repeat(15) }] }, { id: assistant, role: 'assistant', createdAt: index * 2 + 11, content: [{ type: 'text', text: '这是保留的合成历史，包含完整结果与说明。'.repeat(100) }] })
    turns.push({ id: `${id}-turn-${index}`, inputMessageId: user, assistantMessageId: assistant, status: 'completed', startedAt: index * 2 + 10, completedAt: index * 2 + 11, outputMessageIds: [assistant] })
  }
  return { schemaVersion: 1, id, revision: 0, createdAt: 1, updatedAt: rounds * 2 + 20, modelId: 'local-fixture', messages, turns, contextCheckpoints: [] }
}
function lifecycleRead(snapshot: HarnessSessionSnapshot) {
  const turn = snapshot.turns.at(-1)!
  return history.readHbsHarnessCoreTurnHistoryCommit({ sessionId: snapshot.id, turnId: turn.id, inputMessageId: turn.inputMessageId, assistantMessageId: turn.assistantMessageId!, expectedStatus: turn.status })
}
async function measuredSave(storage: HbsHarnessStorage, next: HarnessSessionSnapshot, expectedRevision: number): Promise<Sample> {
  const changed = totalChanges(), start = performance.now()
  const promise = storage.save(next, expectedRevision), syncMs = performance.now() - start
  await promise
  return { syncMs, totalMs: performance.now() - start, changedRows: totalChanges() - changed }
}


async function measureHistoryAndSave(rounds: number) {
  const id = `adapter-${rounds}`, storage = new HbsHarnessStorage({ resolveDatabase: getDb })
  let current = seed(id, rounds)
  const prefix = current.messages
  await storage.save(current, null)
  const reads: number[] = []
  const expectedPage = history.readHbsHarnessCoreSessionHistory({ sessionId: id }).messagePage
  for (let sample = 0; sample < configuration.samples + configuration.warmup; sample++) {
    const start = performance.now(), value = lifecycleRead(current), elapsed = performance.now() - start
    assert.equal(value.messageCount, rounds * 2)
    assert.deepEqual(value.messagePage.messages.map(message => message.id), expectedPage.messages.map(message => message.id))
    if (sample >= configuration.warmup) reads.push(elapsed)
    await yieldToHost()
  }
  const activeUser = `${id}-active-user`, activeAssistant = `${id}-active-assistant`, activeTurn = `${id}-active-turn`
  const admitted: HarnessSessionSnapshot = { ...current, revision: current.revision + 1, updatedAt: current.updatedAt + 1,
    messages: [...current.messages, { id: activeUser, role: 'user', createdAt: current.updatedAt + 1, content: [{ type: 'text', text: 'Continue the local benchmark.' }] }],
    turns: [...current.turns, { id: activeTurn, status: 'running', startedAt: current.updatedAt + 1, inputMessageId: activeUser, assistantMessageId: activeAssistant, outputMessageIds: [] }],
  }
  await storage.save(admitted, current.revision); current = admitted
  const observations: Sample[] = [], toolCalls: Sample[] = [], toolResults: Sample[] = []
  for (let sample = 0; sample < configuration.samples + configuration.warmup; sample++) {
    const next: HarnessSessionSnapshot = { ...current, revision: current.revision + 1, updatedAt: current.updatedAt + 1,
      turns: current.turns.map(turn => turn.id === activeTurn ? { ...turn, pendingAssistant: { id: `${id}-pending`, role: 'assistant', createdAt: admitted.updatedAt, content: [{ type: 'text', text: '正在检查。'.repeat(sample + 1) }] } } : turn),
    }
    const row = await measuredSave(storage, next, current.revision)
    current = next
    if (sample >= configuration.warmup) observations.push(row)
    await yieldToHost()
  }
  for (let sample = 0; sample < configuration.samples + configuration.warmup; sample++) {
    const callId = `${id}-call-${sample}`
    for (const result of [false, true]) {
      const message: HarnessMessage = result
        ? { id: `${callId}-result`, role: 'tool', createdAt: current.updatedAt + 1, content: [{ type: 'text', text: `Synthetic result ${sample}. ` + 'Retained tool output. '.repeat(100) }], toolResult: { callId, toolName: 'benchmark_read', status: 'completed', isError: false } }
        : { id: `${callId}-message`, role: 'assistant', createdAt: current.updatedAt + 1, content: [], toolCalls: [{ id: callId, name: 'benchmark_read', arguments: { path: `file-${sample}.ts` }, argumentsJson: JSON.stringify({ path: `file-${sample}.ts` }) }] }
      const next: HarnessSessionSnapshot = { ...current, revision: current.revision + 1, updatedAt: current.updatedAt + 1, messages: [...current.messages, message],
        turns: current.turns.map(turn => turn.id === activeTurn ? { ...turn, outputMessageIds: [...turn.outputMessageIds, message.id] } : turn),
      }
      const row = await measuredSave(storage, next, current.revision)
      current = next
      if (sample >= configuration.warmup) (result ? toolResults : toolCalls).push(row)
      await yieldToHost()
    }
  }
  const reloaded = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(id)
  assert.deepEqual(reloaded!.messages.slice(0, rounds * 2), prefix)
  assert.deepEqual(reloaded!.turns.at(-1)!.pendingAssistant, current.turns.at(-1)!.pendingAssistant)
  assert.deepEqual(reloaded!.messages.slice(rounds * 2), current.messages.slice(rounds * 2))
  return {
    rounds, retainedOriginalMessages: prefix.length, finalMessages: reloaded!.messages.length,
    lifecycle: { samples: reads, pageSize: expectedPage.messages.length },
    observation: { samples: observations }, toolCall: { samples: toolCalls }, toolResult: { samples: toolResults },
  }
}

async function measureRuntime(rounds: number) {
  const id = `runtime-${rounds}`
  let saves: Sample[] = [], requestPhase = 0, executionCount = 0
  let loads: number[] = []
  // Preserve every storage capability, particularly loadForTurn and deferred
  // tool results. A partial adapter silently forces the full-history path.
  class TimedStorage extends HbsHarnessStorage {
    override async loadForTurn(sessionId: string) {
      const start = performance.now()
      const snapshot = await super.loadForTurn(sessionId)
      loads.push(performance.now() - start)
      return snapshot
    }

    override async save(next: HarnessSessionSnapshot, revision: number | null) {
      const changed = totalChanges(), start = performance.now()
      const promise = super.save(next, revision)
      const syncMs = performance.now() - start
      await promise
      saves.push({ syncMs, totalMs: performance.now() - start, changedRows: totalChanges() - changed })
    }
  }
  const initial = seed(id, rounds)
  await new HbsHarnessStorage({ resolveDatabase: getDb }).save(initial, null)
  const bind = (storage: TimedStorage) => createHarnessCore({
    storage, compactor: null, config: { context: { defaultContextWindowTokens: 20_000_000 } },
    inputTokenEstimator: HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR,
    planningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'openai', model: 'gpt-6-luna' }),
    tools: [{ name: 'benchmark_read', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: () => { executionCount++; return { status: 'completed', content: [{ type: 'text', text: 'Synthetic retained result. '.repeat(100) }] } } }],
    model: { async *stream(): AsyncGenerator<HarnessModelEvent> {
      requestPhase++
      if (requestPhase === 1) { yield { type: 'tool_call', call: { id: `runtime-call-${executionCount}`, name: 'benchmark_read', arguments: {}, argumentsJson: '{}' } }; yield { type: 'done', finishReason: 'tool_calls' }; return }
      yield { type: 'text_delta', delta: 'The local fixture completed.' }; yield { type: 'done', finishReason: 'stop' }
    } },
  })
  const samples = []
  for (let sample = 0; sample < configuration.samples + configuration.warmup; sample++) {
    saves = []; loads = []; requestPhase = 0
    const start = performance.now(), marks: Record<string, number> = {}, events: string[] = []
    // Host binds a new adapter and planning estimator per admitted turn and
    // checks for an interrupted turn before handing control to Core.
    const storage = new TimedStorage({ resolveDatabase: getDb })
    const core = bind(storage)
    const current = await storage.loadForTurn(id)
    assert.ok(current && !current.turns.some(turn => turn.status === 'running'))
    const turnId = `${id}-measured-turn-${sample}`, inputMessageId = `${id}-measured-user-${sample}`, assistantMessageId = `${id}-measured-assistant-${sample}`
    for await (const event of core.runTurn({ sessionId: id, turnId, inputMessageId, assistantMessageId, message: [{ type: 'text', text: 'Run the local synthetic read.' }] })) {
      events.push(event.type)
      marks[event.type] ??= performance.now() - start
      if (event.type === 'turn_started' || event.type === 'turn_completed') {
        // Product lifecycle consumers hydrate at these boundaries. Exclude transport and UI.
        const turn: HarnessTurnSnapshot = event.type === 'turn_started' ? { id: event.turnId, inputMessageId: event.inputMessage.id, assistantMessageId, status: 'running', startedAt: event.timestamp, outputMessageIds: [] } : event.session.turns.at(-1)!
        const snapshot = { ...initial, id, turns: [turn] }
        lifecycleRead(snapshot)
      }
    }
    const totalMs = performance.now() - start
    assert.ok(loads.length > 1, 'Core did not request a turn window')
    assert.equal(requestPhase, 2)
    assert.equal(events.at(-1), 'turn_completed')
    assert.ok(events.includes('tool_result'))
    if (sample >= configuration.warmup) samples.push({ totalMs, marks, loads, saves: [...saves], saveCount: saves.length, saveSyncMs: saves.reduce((sum, row) => sum + row.syncMs, 0), changedRows: saves.reduce((sum, row) => sum + row.changedRows, 0) })
    await yieldToHost()
  }
  const final = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(id)
  assert.deepEqual(final!.messages.slice(0, initial.messages.length), initial.messages)
  assert.equal(executionCount, configuration.samples + configuration.warmup)
  return { rounds, samples, executions: executionCount, finalMessages: final!.messages.length }
}

async function measureInterleaved(count: number) {
  const rounds = configuration.interleavedRounds
  const sessions = []
  for (let index = 0; index < count; index++) {
    const id = `interleaved-${count}-${index}`, storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const initial = seed(id, rounds)
    await storage.save(initial, null)
    const at = initial.updatedAt + 1, inputMessageId = `${id}-active-user`, assistantMessageId = `${id}-active-assistant`
    await storage.save({ ...initial, revision: 1, updatedAt: at, messages: [...initial.messages, { id: inputMessageId, role: 'user', createdAt: at, content: [{ type: 'text', text: 'Continue.' }] }],
      turns: [...initial.turns, { id: `${id}-active-turn`, status: 'running', startedAt: at, inputMessageId, assistantMessageId, outputMessageIds: [] }],
    }, 0)
    sessions.push({ storage, initial, current: (await storage.load(id))! })
  }
  const samples = []
  for (let sample = 0; sample < configuration.warmup + configuration.samples; sample++) {
    const start = performance.now(), saves = []
    for (const session of sessions) {
      const current = session.current, turn = current.turns.at(-1)!
      const next: HarnessSessionSnapshot = { ...current, revision: current.revision + 1, updatedAt: current.updatedAt + 1,
        turns: [...current.turns.slice(0, -1), { ...turn, pendingAssistant: { id: `${current.id}-pending`, role: 'assistant', createdAt: turn.startedAt, content: [{ type: 'text', text: `Synthetic observation ${sample}.` }] } }],
      }
      saves.push(await measuredSave(session.storage, next, current.revision))
      session.current = next
    }
    if (sample >= configuration.warmup) samples.push({ batchMs: performance.now() - start, saves })
    await yieldToHost()
  }
  for (const session of sessions) {
    const restored = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(session.current.id)
    assert.deepEqual(restored!.messages.slice(0, rounds * 2), session.initial.messages)
    assert.deepEqual(restored!.turns.at(-1)!.pendingAssistant, session.current.turns.at(-1)!.pendingAssistant)
  }
  return { sessions: count, roundsPerSession: rounds, samples }
}

async function main() {
  const adapter = [], runtime = [], interleaved = []
  try {
    for (const rounds of configuration.rounds) adapter.push(await measureHistoryAndSave(rounds))
    for (const rounds of configuration.rounds) runtime.push(await measureRuntime(rounds))
    for (const count of configuration.interleaved) interleaved.push(await measureInterleaved(count))
    writeFileSync(path.join(configuration.directory, 'results.json'), JSON.stringify({
      configuration, versions: process.versions, adapter, runtime, interleaved,
    }))
  } finally { await closeDatabase() }
}
void main().catch(error => { console.error(error instanceof Error ? error.stack?.slice(0, 4000) : String(error)); process.exitCode = 1 })

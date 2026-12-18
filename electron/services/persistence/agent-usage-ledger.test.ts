// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessModel } from '@hongbaoshu/harness-core'
import { agentUsageDimensions } from '@shared/agents/agentUsage'
import { createTestHarnessModelRequest } from '../providers/test-support'
import {
  agentUsageGeneration,
  clearAgentUsageInDatabase,
  recordModel3dUsage,
  ensureAgentUsageLedger,
  writeAgentUsageFact,
  type AgentUsageFact,
} from './agent-usage-ledger'
import { meterModel, type UsageContext } from './agent-usage-observer'
import { readAgentUsageInDatabase } from './agent-usage-read-model'
import type { AgentUsageReader } from './agent-usage-reader'
import { createHbsHarnessCoreAssistantMetadata } from './database/hbs-harness-core-presentation'
import { encodeHarnessMessageToHbsDbMessage } from './database/hbs-harness-message-codec'
import {
  appendSessionHistoryMessageSnapshot,
  garbageCollectUnreachableSessionHistoryRollouts,
  getSessionHistoryLineageHead,
  initializeEmptySessionHistoryLineage,
  initializeSessionHistoryLineageFromHistoryPosition,
  resetSessionHistoryLineage,
  type SessionHistoryLineageMessage,
} from './database/session-history-lineage'
import { ensureSessionHistoryLineageSchema } from './database/session-history-lineage-schema'
import { ensureWorkbenchSchema } from './database/workbench-schema'

describe('profile-local agent usage ledger', () => {
  let db: Database.Database
  let directory: string | undefined
  const date = '2026-12-13'
  const now = new Date(date + 'T12:00:00').getTime()
  const otherDay = new Date('2026-11-01T23:55:00').getTime()
  const tokens = (n: number) => ({ inputTokens: n + 10, cacheReadInputTokens: 20, outputTokens: 10 })
  const fact = (id: string, override: Partial<AgentUsageFact> = {}): AgentUsageFact => ({
    id, rootRunId: id, runId: id, provider: 'example', model: 'test', startedAt: now,
    status: 'completed', executor: 'chat', origin: 'chat', trigger: 'manual', kind: 'answer',
    evidence: 'observed', mode: 'foreground', usage: tokens(100), ...override,
  })
  function addSession(id: string, metadata: Record<string, unknown>) {
    db.prepare('INSERT INTO sessions (id, title, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      id, 'session_title_do_not_store', JSON.stringify(metadata), now, now)
  }
  function addMessage(id: string, n: number, override: Record<string, unknown> = {}, backend = 'native_agent') {
    const metadata = JSON.stringify({ providerUsage: {
      source: 'test', scope: 'request', provider: 'example', model: 'test', requestSequence: 1,
      rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'input_plus_output', ...tokens(n), ...override,
    } })
    db.prepare(`INSERT INTO messages (id,session_id,role,content,backend_type,model_id,timestamp,history_sequence,metadata)
      VALUES (?,?, 'assistant','message_text_do_not_store',?,'test',?,1,?)`).run(id + '-message', id, backend, now, metadata)
  }
  function appendUsage(sessionId: string, sequence: number, amount: number) {
    const providerUsage = {
      ...tokens(amount), source: 'test', provider: 'example', model: 'test', requestSequence: 1, scope: 'request',
      rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'input_plus_output',
    }
    appendSessionHistoryMessageSnapshot(db, { sessionId, now, message: {
      id: 'answer-' + sequence, sessionId, role: 'assistant', content: 'do_not_store', backendType: 'native_agent',
      timestamp: now, historySequence: sequence, isComplete: true, metadata: JSON.stringify({ providerUsage }),
    } })
  }

  beforeEach(() => {
    db = new Database(':memory:')
    db.pragma('foreign_keys=ON')
    ensureWorkbenchSchema(db)
  })
  afterEach(async () => {
    db.close()
    vi.restoreAllMocks()
    if (directory) { await rm(directory, { recursive: true, force: true }); directory = undefined }
  })

  it('records a Hy3D task once across restarts, keeps zero and unknown credits distinct and respects clears', () => {
    addSession('scene', {})
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    const request = { id: 'private-job', sessionId: 'scene', turnId: 'turn', acceptedAt: now, status: 'completed' as const, model: 'hy-3d-3.6' }
    writeAgentUsageFact(db, generation, fact('answer', { sessionId: 'scene', runId: JSON.stringify(['scene', 'turn']) }))
    expect(recordModel3dUsage(db, generation, { ...request, credits: 45 })).toBe(true)
    const backup = db.serialize()
    db.close()
    db = new Database(backup)
    ensureAgentUsageLedger(db)
    recordModel3dUsage(db, generation, request)
    recordModel3dUsage(db, generation, { ...request, id: 'zero', credits: 0 })
    recordModel3dUsage(db, generation, { ...request, id: 'unknown' })
    const details = readAgentUsageInDatabase(db, { date, provider: 'tencent_hunyuan' }, now)
    expect(details).toMatchObject({ measuredRequests: 0, unmeasuredRequests: 3 })
    expect(details.details).toHaveLength(3)
    expect(details.details.filter(row => row.providerCredits == null)).toHaveLength(1)
    expect(details.details).toContainEqual(expect.objectContaining({ providerCredits: 0, totalTokens: null }))
    const model = details.details.find(row => row.providerCredits === 45)!
    expect(model).toMatchObject({ kind: 'modality', capability: 'model3d.generate', model: request.model })
    expect(JSON.stringify(details)).not.toContain('private-job')
    expect(readAgentUsageInDatabase(db, { date, rootRunId: model.rootRunId }, now).details).toHaveLength(4)
    clearAgentUsageInDatabase(db)
    expect(recordModel3dUsage(db, generation, { ...request, credits: 45 })).toBe(false)
    expect(readAgentUsageInDatabase(db, { date }, now).details).toEqual([])
    addSession('temporary', { conversationContext: { lifecycle: { kind: 'ephemeral' } } })
    recordModel3dUsage(db, agentUsageGeneration(db), { ...request, sessionId: 'temporary', credits: 45 })
    expect(readAgentUsageInDatabase(db, { date }, now).details).toEqual([])
  })

  it('preserves historical costs and links across restart without counting old cache maintenance as chat hits', () => {
    addSession('chat', { workspaceContext: 'disabled' })
    ensureAgentUsageLedger(db)
    // Simulate the retired schema, including an unreadable private annotation.
    db.exec('ALTER TABLE agent_usage_facts ADD COLUMN maintenance TEXT')
    const old = db.prepare(`INSERT INTO agent_usage_facts
      (id, workspace, sessionId, sessionKey, rootRunId, runId, startedAt, status, executor, origin, trigger,
       kind, mode, evidence, operation, provider, model, retry, requests, inputTokens, outputTokens,
       cacheReadInputTokens, cacheCreationInputTokens, reservedTokens, maintenance)
      VALUES (?, 'unbound', 'chat', 'opaque', 'root', 'run', ?, ?, 'system', 'chat', 'schedule',
       ?, 'background', 'observed', ?, 'example', 'test', 0, ?, ?, ?, ?, ?, 6002, '{private')`)
    old.run('plan', now, 'planned', 'operation', 'cache_maintenance', 0, null, null, null, null)
    old.run('attempt', now, 'zero', 'maintenance', 'cache_maintenance', 1, 6002, 0, 4000, 2000)
    old.run('incomplete', now, 'running', 'maintenance', 'cache_maintenance', 1, null, null, null, null)
    old.run('kind-only', now, 'zero', 'maintenance', null, 1, 50, 0, 50, 0)
    const persisted = () => db.prepare('SELECT * FROM agent_usage_facts WHERE maintenance IS NOT NULL ORDER BY id').all()
    const original = persisted()
    const bytes = db.serialize()
    db.close()
    db = new Database(bytes)
    ensureAgentUsageLedger(db)
    const write = (id: string, usage: AgentUsageFact['usage']) => writeAgentUsageFact(db, agentUsageGeneration(db),
      fact(id, { sessionId: 'chat', workspacePath: null, usage }))
    write('hit', { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 25, cacheWriteInputTokens: 8 })
    write('zero', { inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 })
    write('missing', { inputTokens: 10, outputTokens: 0 })

    const total = readAgentUsageInDatabase(db, { date }, now)
    expect(total).toMatchObject({ totalTokens: 2089, measuredRequests: 4, unmeasuredRequests: 2, operations: 1,
      cachedInputTokens: 25, cacheMeasuredInputTokens: 110, cacheMeasuredRequests: 2, cacheCreationInputTokens: 2008 })
    for (const dimension of ['provider', 'model'] as const) {
      expect(total.groups[dimension]).toMatchObject([{ cachedInputTokens: 25, cacheMeasuredInputTokens: 110, cacheMeasuredRequests: 2 }])
    }
    expect(total.groups.operation.find(item => item.key === '')).toMatchObject({ cachedInputTokens: 25, cacheMeasuredInputTokens: 110 })
    const chat = readAgentUsageInDatabase(db, { date, executor: 'chat' }, now)
    expect(chat).toMatchObject({ totalTokens: 87, cachedInputTokens: 25, cacheCreationInputTokens: 8 })
    expect(chat.details).toContainEqual(expect.objectContaining({ cachedInputTokens: 0, cacheCreationInputTokens: 0, totalTokens: 10 }))
    expect(chat.details).toContainEqual(expect.objectContaining({ cachedInputTokens: null, cacheCreationInputTokens: null, totalTokens: null }))
    const history = readAgentUsageInDatabase(db, { date, operation: 'cache_maintenance' }, now)
    expect(history).toMatchObject({ totalTokens: 2002, measuredRequests: 1, unmeasuredRequests: 1, operations: 1,
      cachedInputTokens: 4000, cacheMeasuredInputTokens: 6002, cacheCreationInputTokens: 2000 })
    expect(history.details.map(item => item.status).sort()).toEqual(['interrupted', 'unknown', 'zero'])
    expect(history.details.every(item => item.sessionId === 'chat' && !('maintenance' in item))).toBe(true)
    expect(JSON.stringify(total)).not.toContain('{private')
    expect(total.predictions).toBeUndefined()
    expect(persisted()).toEqual(original)
  })

  it('upgrades existing ledger rows without inferring cache TTLs or changing historical denominators', () => {
    ensureAgentUsageLedger(db)
    writeAgentUsageFact(db, agentUsageGeneration(db), fact('legacy'))
    db.exec('ALTER TABLE agent_usage_facts DROP COLUMN cacheMeasuredInputTokens')
    db.exec('ALTER TABLE agent_usage_facts DROP COLUMN cacheWriteTokensByTtl')
    ensureAgentUsageLedger(db)
    const previous = readAgentUsageInDatabase(db, {}, now)
    expect(previous).toMatchObject({ totalTokens: 100, cachedInputTokens: 20, cacheMeasuredInputTokens: 110 })
    expect(previous.cacheWriteTokensByTtl).toBeUndefined()
    writeAgentUsageFact(db, agentUsageGeneration(db), fact('fresh', {
      usage: { ...tokens(100), cacheWriteInputTokens: 40, cacheWriteTokensByTtl: { '5m': 40 } },
    }))
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({
      totalTokens: 200, cacheMeasuredInputTokens: 220, ordinaryInputTokens: 50, cacheWriteTokensByTtl: { '5m': 40 },
    })
  })

  it('cuts over one time with frozen legacy attribution, unknown buckets, and no CLI or ephemeral messages', () => {
    addSession('chat', { preferredWorkspacePath: 'F:/A' }); addMessage('chat', 80)
    addSession('plugin', { extensionInstallationId: 'install-a', extensionPackageId: 'demo.extension', sessionProfile: 'extension-agent', workspaceContext: 'disabled' })
    addMessage('plugin', 180)
    addSession('routine', { sessionProfile: 'secretary-topic', secretaryBackground: true, secretaryRoutineId: 'a' })
    addMessage('routine', 280)
    addSession('unknown', { preferredWorkspacePath: 'F:/A' }); addMessage('unknown', 380, { cacheReadInputTokens: undefined })
    addSession('external', { preferredWorkspacePath: 'F:/A' }); addMessage('external', 480, {}, 'codex')
    addSession('private', { conversationContext: { lifecycle: { kind: 'ephemeral' } } }); addMessage('private', 500)
    ensureAgentUsageLedger(db)
    db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify({ preferredWorkspacePath: 'F:/B' }), 'chat')
    addSession('after', {}); addMessage('after', 1000)
    ensureAgentUsageLedger(db)
    const prepare = vi.spyOn(db, 'prepare')
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: 540, measuredRequests: 3, unmeasuredRequests: 1, sessionCount: 4 })
    expect(readAgentUsageInDatabase(db, { workspacePath: 'F:/A' }, now)).toMatchObject({ totalTokens: 80, unmeasuredRequests: 1 })
    expect(readAgentUsageInDatabase(db, { workspacePath: 'F:/B' }, now).totalTokens).toBe(0)
    expect(readAgentUsageInDatabase(db, { workspace: 'unbound', packageId: 'demo.extension', installationId: 'install-a' }, now).totalTokens).toBe(180)
    expect(readAgentUsageInDatabase(db, { workspace: 'unknown', trigger: 'routine', executor: 'secretary', evidence: 'legacy' }, now)).toMatchObject({ totalTokens: 280, backgroundRequests: 1 })
    expect(prepare.mock.calls.some(([sql]) => sql.includes('messages') || sql.includes('payload_json'))).toBe(false)
  })

  it('keeps historical attempts distinct, takes the last request snapshot and survives a malformed neighbor', () => {
    addSession('id', {})
    initializeEmptySessionHistoryLineage(db, { sessionId: 'id', now })
    for (const [index, count] of [100, 150, 200, 300].entries()) {
      const id = 'answer-' + index
      const providerUsage = {
        ...tokens(count), source: 'test', provider: 'example', model: 'model', requestSequence: 1, scope: 'turn',
        rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output', requests: [{ ...tokens(count), requestSequence: 1, providerRequestId: index < 2 ? 'first' : id }],
      }
      appendSessionHistoryMessageSnapshot(db, { sessionId: 'id', now, message: {
        id, sessionId: 'id', role: 'assistant', content: 'do_not_store', backendType: 'native_agent',
        timestamp: now, historySequence: index + 1, isComplete: true, metadata: JSON.stringify({ providerUsage }),
      } })
    }
    db.prepare("UPDATE session_history_entries SET payload_json='{' WHERE message_id='answer-2'").run()
    ensureAgentUsageLedger(db)
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: 450, measuredRequests: 2 })
  })

  it('resumes exactly the frozen prefixes after interruption without double-counting later live requests', async () => {
    addSession('old', { preferredWorkspacePath: 'F:/old' })
    initializeEmptySessionHistoryLineage(db, { sessionId: 'old', now })
    appendUsage('old', 1, 80)
    ensureAgentUsageLedger(db)
    expect(db.prepare('SELECT count(*) FROM agent_usage_pending').pluck().get()).toBe(1)
    db.prepare('UPDATE sessions SET metadata=?').run(JSON.stringify({ preferredWorkspacePath: 'F:/new' }))
    appendUsage('old', 2, 120)
    writeAgentUsageFact(db, agentUsageGeneration(db), fact('new', { usage: tokens(120), sessionId: 'old', workspacePath: 'F:/new' }))
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: 200, measuredRequests: 2 })
    const interrupted = db.serialize()
    db.close()
    db = new Database(interrupted)
    ensureAgentUsageLedger(db)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(db.prepare('SELECT count(*) FROM agent_usage_pending').pluck().get()).toBe(0)
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: 200, measuredRequests: 2 })
    expect(readAgentUsageInDatabase(db, { workspacePath: 'F:/old' }, now)).toMatchObject({ totalTokens: 80 })
    expect(readAgentUsageInDatabase(db, { workspacePath: 'F:/new' }, now)).toMatchObject({ totalTokens: 120 })
  })

  it('retains a pending source through session deletion, GC and explicit history reset', () => {
    for (const id of ['first', 'second']) {
      addSession(id, { preferredWorkspacePath: 'F:/old' })
      initializeEmptySessionHistoryLineage(db, { sessionId: id, now })
      appendUsage(id, 1, 80)
    }
    ensureAgentUsageLedger(db)
    db.prepare('DELETE FROM sessions WHERE id=?').run('first')
    garbageCollectUnreachableSessionHistoryRollouts(db)
    resetSessionHistoryLineage(db, 'second', now)
    expect(db.prepare('SELECT count(*) FROM session_history_entries').pluck().get()).toBe(0)
    expect(db.prepare('SELECT count(*) FROM agent_usage_pending').pluck().get()).toBe(0)
    const result = readAgentUsageInDatabase(db, { date, workspacePath: 'F:/old' }, now)
    expect(result).toMatchObject({ totalTokens: 160, sessionCount: 2 })
    expect(result.details.flatMap(d => d.sessionId ? [d.sessionId] : [])).toEqual(['second'])
  })

  it('discards queued legacy sources on clear, even before migration initialized', async () => {
    addSession('history', {})
    initializeEmptySessionHistoryLineage(db, { sessionId: 'history', now })
    appendUsage('history', 1, 80)
    const initial = db.serialize()
    ensureAgentUsageLedger(db)
    clearAgentUsageInDatabase(db)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(0)
    db.close()
    db = new Database(initial)
    clearAgentUsageInDatabase(db)
    ensureAgentUsageLedger(db)
    expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(0)
    expect(db.prepare('SELECT count(*) FROM session_history_entries').pluck().get()).toBe(1)
  })

  it('separates executors from the initiating delegation, normalizes model keys, and retains partial coverage', () => {
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    const chief = { executor: 'secretary', origin: 'secretary', packageId: 'hbs.secretary', workspacePath: null } as const
    writeAgentUsageFact(db, generation, fact('chief', { ...chief, startedAt: otherDay }))
    const delegated = fact('plugin', {
      parentRunId: 'chief', executor: 'plugin', trigger: 'delegation', mode: 'background',
      workspacePath: 'F:/project', packageId: 'example.workspace', installationId: 'local', appId: 'studio',
      provider: 'other', usage: tokens(800), retry: true,
    })
    writeAgentUsageFact(db, generation, delegated)
    writeAgentUsageFact(db, generation, delegated)
    writeAgentUsageFact(db, generation, fact('reply', { ...chief, parentRunId: 'plugin', rootRunId: 'plugin' }))
    const result = readAgentUsageInDatabase(db, {}, now)
    expect(result).toMatchObject({ totalTokens: 1000, measuredRequests: 3, retries: 1, backgroundRequests: 1, details: [] })
    expect(result.groups.model).toHaveLength(2)
    expect(result.groups.origin).toMatchObject([{ key: 'secretary', totalTokens: 1000 }])
    expect(result.groups.executor).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'secretary', totalTokens: 200 }), expect.objectContaining({ key: 'plugin', totalTokens: 800 }),
    ]))
    for (const group of agentUsageDimensions) {
      expect(result.groups[group].reduce((sum, item) => sum + (item.totalTokens ?? 0), 0), group).toBe(1000)
    }
    const model = result.groups.model.find(group => group.provider === 'other')!.key
    const project = { date, model, workspacePath: 'F:/project', executor: 'plugin', origin: 'secretary', trigger: 'delegation', installationId: 'local', appId: 'studio' }
    const scoped = readAgentUsageInDatabase(db, project, now)
    expect(scoped).toMatchObject({ totalTokens: 800, details: [{ installationId: 'local', appId: 'studio', mode: 'background' }] })
    expect(scoped.days).toHaveLength(1)
    const rootRunId = scoped.details[0].rootRunId
    expect(rootRunId).not.toBe('chief')
    expect(readAgentUsageInDatabase(db, { rootRunId }, now)).toMatchObject({ totalTokens: 1000, recent: { requests: 3 } })
    expect(readAgentUsageInDatabase(db, { workspacePath: 'F:/project', rootRunId }, now).totalTokens).toBe(800)
    expect(readAgentUsageInDatabase(db, { date: '2026-11-01' }, now)).toMatchObject({ totalTokens: 100, recent: { requests: 1 } })
    expect(readAgentUsageInDatabase(db, { ...project, trigger: 'manual' }, now).totalTokens).toBe(0)
  })

  it('never promotes incomplete snapshots, never double-counts retries, and pairs cache independently', () => {
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    const active = fact('a', { status: 'running' })
    writeAgentUsageFact(db, generation, active)
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: null, cachedInputTokens: null, unmeasuredRequests: 1 })
    writeAgentUsageFact(db, generation, { ...active, status: 'partial', finishedAt: now })
    writeAgentUsageFact(db, generation, fact('retry', { status: 'failed', finishedAt: now, retry: true }))
    writeAgentUsageFact(db, generation, fact('retry', { status: 'running', usage: tokens(1000) }))
    writeAgentUsageFact(db, generation, fact('summary', { kind: 'summary', usage: { inputTokens: 300, cacheReadInputTokens: 200 } }))
    writeAgentUsageFact(db, generation, fact('invalid-pair', { usage: { ...tokens(10), cacheReadInputTokens: 100 } }))
    writeAgentUsageFact(db, generation, fact('zero', { usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } }))
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({
      totalTokens: 100, cachedInputTokens: 220, cacheMeasuredInputTokens: 410, cacheMeasuredRequests: 3,
      measuredRequests: 2, unmeasuredRequests: 3, retries: 1,
    })
    expect(readAgentUsageInDatabase(db, { measurement: 'unmeasured' }, now).totalTokens).toBeNull()
    expect(readAgentUsageInDatabase(db, { kind: 'summary' }, now)).toMatchObject({ totalTokens: null, cachedInputTokens: 200 })
    writeAgentUsageFact(db, generation, fact('snapshot', { status: 'running' }))
    writeAgentUsageFact(db, generation, fact('snapshot', { usage: { inputTokens: 200, outputTokens: 100 }, finishedAt: now }))
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({ totalTokens: 100, unmeasuredRequests: 4, cacheMeasuredRequests: 3 })
  })

  it('keeps 100 local checks separate from the 3 that also needed model sampling', () => {
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    for (let index = 0; index < 100; index++) {
      const run = fact('local' + index, { kind: 'operation', mode: 'background', trigger: 'research' })
      writeAgentUsageFact(db, generation, run)
      if (index < 3) writeAgentUsageFact(db, generation, { ...run, id: 'request' + index, kind: 'inference' })
    }
    const result = readAgentUsageInDatabase(db, {}, now)
    expect(result).toMatchObject({ operations: 100, measuredRequests: 3, backgroundRequests: 3, totalTokens: 300, recent: { requests: 3 } })
    expect(result.days.at(-1)).toMatchObject({ operations: 100, backgroundRequests: 3, totalTokens: 300 })
    expect(readAgentUsageInDatabase(db, { measurement: 'operation' }, now)).toMatchObject({ totalTokens: 0, operations: 100, measuredRequests: 0, unmeasuredRequests: 0 })
  })

  it('detaches links on deletion even if later usage arrives or an identifier is reused', () => {
    addSession('id_do_not_store', { preferredWorkspacePath: 'F:/path_do_not_store' })
    addMessage('id_do_not_store', 100)
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    const request = fact('request_do_not_store', { sessionId: 'id_do_not_store', providerRequestId: 'provider_do_not_store', workspacePath: 'F:/path_do_not_store' })
    writeAgentUsageFact(db, generation, request)
    const before = readAgentUsageInDatabase(db, { date }, now)
    expect(before.details.map(row => row.sessionId)).toEqual(['id_do_not_store', 'id_do_not_store'])
    for (const state of [{ preferredWorkspacePath: 'F:/changed' }, { archivedAt: now }, { trashedAt: 'today', trashKind: 'session' }, { sessionProfile: 'secretary-topic' }]) {
      db.prepare('UPDATE sessions SET metadata=?').run(JSON.stringify(state))
      expect(readAgentUsageInDatabase(db, { date }, now).details.some(row => row.sessionId)).toBe(false)
    }
    db.exec('DELETE FROM sessions')
    addSession('id_do_not_store', {})
    writeAgentUsageFact(db, generation, request)
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_usage_facts').all())).not.toContain('do_not_store')
    const after = readAgentUsageInDatabase(db, { date, workspacePath: 'F:/path_do_not_store' }, now)
    expect(after).toMatchObject({ totalTokens: 200, peakSessionTokens: 200, sessionCount: 1 })
    expect(after.groups).toEqual(before.groups)
    expect(after.details.some(row => row.sessionId)).toBe(false)
  })

  it('exposes only live secretary contacts with matching profile and a public slot', () => {
    db.exec('CREATE TABLE secretary_sessions(id TEXT PRIMARY KEY, slot TEXT, profile TEXT)')
    ensureAgentUsageLedger(db)
    const insert = db.prepare('INSERT INTO secretary_sessions VALUES (?,?,?)')
    for (const [sessionId, slot, profile] of [
      ['chief', 'chief', 'secretary-chief'], ['topic', 'topic:1', 'secretary-topic'],
      ['inbox', 'inbox:extension:1', 'secretary-topic'], ['specialist', 'specialist:1', 'secretary-specialist'],
      ['hidden', 'topic:2', 'secretary-topic'], ['deleted', null, 'secretary-topic'],
      ['mismatch', 'topic:3', 'secretary-topic'], ['archived', 'topic:4', 'secretary-topic'],
    ] as const) {
      addSession(sessionId, { workspaceContext: 'disabled', sessionProfile: profile,
        secretaryBackground: sessionId === 'hidden', archivedAt: sessionId === 'archived' ? now : undefined })
      insert.run(sessionId, slot, sessionId === 'mismatch' ? 'secretary-chief' : profile)
      writeAgentUsageFact(db, agentUsageGeneration(db), fact(sessionId, { sessionId, executor: 'secretary', workspacePath: null }))
    }
    const result = readAgentUsageInDatabase(db, { date }, now)
    expect(result.details).toHaveLength(8)
    expect(result.details.flatMap(item => item.sessionId ? [item.sessionId] : []).sort()).toEqual(['chief', 'topic'])
  })

  it('atomically clears only the current profile and never backfills from retained messages or delayed writes after reopening', async () => {
    addSession('chat', {})
    addMessage('chat', 100)
    ensureAgentUsageLedger(db)
    const generation = agentUsageGeneration(db)
    expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(100)
    const parent = path.resolve('.tmp/test-artifacts')
    mkdirSync(parent, { recursive: true })
    directory = mkdtempSync(path.join(parent, 'agent-usage-clear-'))
    const file = path.join(directory, 'profile.db')
    await db.backup(file)
    const profile = new Database(file)
    try {
      expect(() => db.transaction(() => {
        clearAgentUsageInDatabase(db)
        expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(0)
        throw new Error('cancel')
      })()).toThrow('cancel')
      expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(100)
      clearAgentUsageInDatabase(db)
      expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(0)
      expect(readAgentUsageInDatabase(profile, {}, now).totalTokens).toBe(100)
      clearAgentUsageInDatabase(profile)
    } finally { profile.close() }
    db.close(); db = new Database(file)
    ensureAgentUsageLedger(db)
    expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1)
    expect(writeAgentUsageFact(db, generation, fact('late', { sessionId: 'chat' }))).toBe(false)
    expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(0)
    const active = agentUsageGeneration(db)
    expect(writeAgentUsageFact(db, active, fact('new', { sessionId: 'chat' }))).toBe(true)
    expect(readAgentUsageInDatabase(db, {}, now).totalTokens).toBe(100)
  })
})

describe('agent usage observer stream metering', () => {
  let database: Database.Database
  let context: UsageContext
  const sampleUsage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 30, reasoningOutputTokens: 4, cacheWriteInputTokens: 8 }
  const route = { kind: 'answer', provider: 'host', model: 'model' } as const
  const collect = async (model: HarnessModel, id: string) => {
    const types: string[] = []
    for await (const event of model.stream(createTestHarnessModelRequest({
      sessionId: 'chat', turnId: 'turn', requestId: id, modelId: undefined, messages: [],
      cacheHint: { key: 'fixture', stablePrefixMessageCount: 0 },
    }))) types.push(event.type)
    return types
  }

  beforeEach(() => {
    database = new Database(':memory:')
    ensureWorkbenchSchema(database)
    ensureAgentUsageLedger(database)
    context = { database, rootRunId: 'root', runId: 'run', origin: 'chat', executor: 'chat', trigger: 'manual', mode: 'foreground' }
  })
  afterEach(() => {
    if (database.open) database.close()
    vi.restoreAllMocks()
  })

  it('weights only paired continuation inputs and keeps TTL detail out of total tokens', async () => {
    const model = meterModel({ async *stream(input) {
      const counters = input.requestId === 'partial'
        ? { inputTokens: 150, outputTokens: 9, cachedInputTokens: 80, cacheMeasuredInputTokens: 100 }
        : input.requestId === 'missing'
          ? { inputTokens: 500, outputTokens: 10 }
          : input.requestId === 'cold'
            ? { inputTokens: 200, outputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 50, cacheWriteTokensByTtl: { '5m': 0, '1h': 50 } }
            : { inputTokens: 100, outputTokens: 10, cachedInputTokens: 50, cacheWriteInputTokens: 40, cacheWriteTokensByTtl: { '30m': 20, '12h': 20 } }
      yield { type: 'usage', usage: counters, final: true }
      yield { type: 'done' }
    } }, context, route)
    for (const id of ['cold', 'partial', 'missing', 'warm', 'warm']) await collect(model, id)
    expect(readAgentUsageInDatabase(database)).toMatchObject({
      inputTokens: 950, cacheMeasuredInputTokens: 400, cachedInputTokens: 130, cacheMeasuredRequests: 3, partialCacheRequests: 1,
      measuredRequests: 2, unmeasuredRequests: 2, totalTokens: 270, ordinaryInputTokens: 160,
      cacheCreationInputTokens: 90, cacheWriteTokensByTtl: { '30m': 20, '12h': 20, '5m': 0, '1h': 50 },
    })
  })

  it.each([undefined, 80])('requires a consistent write total (%s) before counting TTL details', async cacheWriteInputTokens => {
    const model = meterModel({ async *stream() {
      yield { type: 'usage', usage: { ...sampleUsage, cacheWriteInputTokens, cacheWriteTokensByTtl: { '5m': 100 } }, final: true }
      yield { type: 'done' }
    } }, context, route)
    await collect(model, 'contradictory')
    const stats = readAgentUsageInDatabase(database)
    expect(stats.cacheCreationInputTokens).toBe(cacheWriteInputTokens ?? null)
    expect(stats.ordinaryInputTokens).toBeUndefined()
    expect(stats.cacheWriteTokensByTtl).toBeUndefined()
  })

  it('does not fill missing buckets from another snapshot or count incomplete streams as zero', async () => {
    const model = meterModel({ async *stream(input) {
      yield { type: 'usage', usage: sampleUsage, final: false }
      if (input.requestId === 'partial') throw new Error('connection lost')
      yield { type: 'usage', usage: { inputTokens: 123, outputTokens: 22 }, final: true }
      yield { type: 'done' }
    } }, context, route)
    await expect(collect(model, 'partial')).rejects.toThrow('connection lost')
    await collect(model, 'final')
    expect(readAgentUsageInDatabase(database)).toMatchObject({
      measuredRequests: 0, unmeasuredRequests: 2, cachedInputTokens: null, totalTokens: null,
    })
  })

  it('retains a terminal usage even on a failed response and counts retries independently of duplicate events', async () => {
    const model = meterModel({ async *stream(input) {
      yield { type: 'usage', usage: sampleUsage, final: true }
      yield { type: 'usage', usage: sampleUsage, final: true }
      if (input.requestId === 'first') yield { type: 'error', message: 'unavailable' }
      else yield { type: 'done' }
    } }, context, { ...route, isRetry: id => id === 'second' })
    await collect(model, 'first')
    await collect(model, 'second')
    await collect(model, 'second')
    expect(readAgentUsageInDatabase(database)).toMatchObject({
      measuredRequests: 2, retries: 1, totalTokens: 160, cacheCreationInputTokens: 16, cachedInputTokens: 60,
    })
  })

  it('fences a delayed stream across a clear, while the next sample in this turn still counts', async () => {
    const model = meterModel({ async *stream(input) {
      yield { type: 'usage', usage: sampleUsage, final: false }
      if (input.requestId === 'old') clearAgentUsageInDatabase(database)
      yield { type: 'usage', usage: sampleUsage, final: true }
      yield { type: 'done' }
    } }, context, route)
    await collect(model, 'old')
    expect(readAgentUsageInDatabase(database).measuredRequests).toBe(0)
    await collect(model, 'new')
    expect(readAgentUsageInDatabase(database).totalTokens).toBe(80)
  })

  it('does not replay or interrupt a model call if local accounting fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    database.pragma('query_only = ON')
    let calls = 0
    const model = meterModel({ async *stream() {
      calls++
      yield { type: 'usage', usage: sampleUsage, final: true }
      yield { type: 'done' }
    } }, context, route)
    expect(await collect(model, 'only')).toEqual(['usage', 'done'])
    expect(calls).toBe(1)
    expect(warn).toHaveBeenCalled()
  })
})

describe('Agent usage durable read model', () => {
  let database: Database.Database
  let temporaryDirectory: string | undefined
  const now = new Date(2026, 8, 8, 12).getTime()

  function createSession(id: string, workspacePath: string, lineage = true) {
    database.prepare('INSERT INTO sessions (id, metadata) VALUES (?, ?)').run(id, JSON.stringify({ preferredWorkspacePath: workspacePath }))
    if (lineage) initializeEmptySessionHistoryLineage(database, { sessionId: id, now })
  }
  function usage(totalTokens: number) {
    return { source: 'test-provider', scope: 'request', provider: 'openai', model: 'model-one', requestSequence: 1, usageEventSemantics: 'final_snapshot', rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning', totalTokenSemantics: 'input_plus_output', inputTokens: totalTokens - 10, outputTokens: 10, totalTokens, cacheReadInputTokens: 20 }
  }
  function message(sessionId: string, id: string, totalTokens: number, timestamp = now - 1000): SessionHistoryLineageMessage {
    return { id, sessionId, role: 'assistant', content: 'Durable answer', backendType: 'native_agent', modelId: 'model-one', timestamp, historySequence: 1, isComplete: true, metadata: JSON.stringify({ providerUsage: usage(totalTokens) }) }
  }
  function insertProjection(value: SessionHistoryLineageMessage) {
    database.prepare('INSERT INTO messages (id, session_id, role, content, backend_type, model_id, timestamp, is_complete, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)').run(value.id, value.sessionId, value.role, value.content, value.backendType, value.modelId, value.timestamp, value.metadata)
  }

  beforeEach(() => {
    database = new Database(':memory:')
    database.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT);
      CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT, content TEXT, backend_type TEXT, model_id TEXT, timestamp INTEGER, is_complete INTEGER, metadata TEXT, PRIMARY KEY (session_id, id));
      CREATE TABLE hbs_harness_core_turns (session_id TEXT, assistant_message_id TEXT);`)
    ensureSessionHistoryLineageSchema(database)
  })
  afterEach(async () => {
    database.close(); vi.restoreAllMocks()
    if (temporaryDirectory) { await rm(temporaryDirectory, { recursive: true, force: true }); temporaryDirectory = undefined }
  })

  it('reuses unchanged statistics across scopes without scanning history again', () => {
    createSession('one', 'F:/one'); createSession('two', 'F:/two')
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: message('one', 'one', 100), now })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'two', message: message('two', 'two', 200), now })
    const global = readAgentUsageInDatabase(database, {}, now)
    const scoped = readAgentUsageInDatabase(database, { workspacePath: 'F:/two' }, now)
    const prepare = vi.spyOn(database, 'prepare')
    expect(readAgentUsageInDatabase(database, {}, now + 1000)).toBe(global)
    expect(readAgentUsageInDatabase(database, { workspacePath: 'F:/two' }, now + 1000)).toBe(scoped)
    expect(prepare.mock.calls.some(([sql]) => sql.includes('payload_json'))).toBe(false)
    expect(global.totalTokens).toBe(260); expect(scoped.totalTokens).toBe(180)
  })

  it('invalidates cached totals after retained usage changes, legacy updates and deletion', () => {
    createSession('one', 'F:/one'); createSession('legacy', 'F:/one', false)
    const first = message('one', 'one', 100)
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: first, now })
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(80)
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: { ...first, metadata: JSON.stringify({ providerUsage: usage(200) }) }, now: now + 1 })
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(180)
    insertProjection(message('legacy', 'legacy', 100))
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(260)
    database.prepare('UPDATE messages SET metadata = ?').run(JSON.stringify({ providerUsage: usage(300) }))
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(460)
    database.prepare('DELETE FROM messages').run()
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(180)
    database.prepare('DELETE FROM session_history_entries').run()
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(0)
  })

  it('refreshes workspace attribution and the local calendar window', () => {
    createSession('one', 'F:/one')
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: message('one', 'one', 100), now })
    expect(readAgentUsageInDatabase(database, { workspacePath: 'F:/one' }, now).totalTokens).toBe(80)
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify({ preferredWorkspacePath: 'F:/two' }), 'one')
    expect(readAgentUsageInDatabase(database, { workspacePath: 'F:/one' }, now).totalTokens).toBe(0)
    const today = readAgentUsageInDatabase(database, { workspacePath: 'F:/two' }, now)
    const tomorrow = readAgentUsageInDatabase(database, { workspacePath: 'F:/two' }, now + 86400000)
    expect(tomorrow.totalTokens).toBe(today.totalTokens)
    expect(tomorrow.days.at(-1)).toMatchObject({ date: '2026-09-09', active: false })
    expect(tomorrow.since).toBeGreaterThan(today.since)
  })

  it('never retains a snapshot read inside a rolled-back transaction and notices external writes', async () => {
    createSession('legacy', 'F:/one', false)
    insertProjection(message('legacy', 'legacy', 100))
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(80)
    expect(() => database.transaction(() => {
      database.prepare('DELETE FROM messages').run()
      expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(0)
      throw new Error('rollback')
    })()).toThrow('rollback')
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(80)

    const parent = path.resolve('.tmp/test-artifacts')
    mkdirSync(parent, { recursive: true })
    temporaryDirectory = mkdtempSync(path.join(parent, 'agent-usage-cache-'))
    const file = path.join(temporaryDirectory, 'usage.db')
    await database.backup(file); database.close(); database = new Database(file)
    const other = new Database(file)
    try {
      expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(80)
      other.prepare('UPDATE messages SET metadata = ?').run(JSON.stringify({ providerUsage: usage(400) }))
      expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(380)
    } finally { other.close() }
  })

  it('counts retained history once across snapshots, branches and the current projection', () => {
    createSession('original', 'F:/workspace')
    const first = message('original', 'response-one', 150)
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'original', message: first, now })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'original', message: { ...first, content: 'Updated projection' }, now: now + 1 })
    insertProjection(first)
    createSession('branch', 'F:/workspace', false)
    initializeSessionHistoryLineageFromHistoryPosition(database, { sessionId: 'branch', historyBase: getSessionHistoryLineageHead(database, 'original'), operation: 'branch_reference', originSessionId: 'original', now })
    insertProjection({ ...first, sessionId: 'branch' })
    const result = readAgentUsageInDatabase(database, {}, now)
    expect(result.totalTokens).toBe(130)
    expect(result.measuredRequests).toBe(1)
    expect(result.days.reduce((sum, day) => sum + (day.totalTokens ?? 0), 0)).toBe(130)
    expect(result.days).toHaveLength(364)
    database.prepare('DELETE FROM messages').run()
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(130)
  })

  it('keeps independent message IDs distinct and filters a real workspace scope', () => {
    createSession('one', 'F:/one'); createSession('two', 'F:/two')
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: message('one', 'same-local-id', 100), now })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'two', message: message('two', 'same-local-id', 250), now })
    expect(readAgentUsageInDatabase(database, {}, now).totalTokens).toBe(310)
    expect(readAgentUsageInDatabase(database, { workspacePath: 'F:/two' }, now).totalTokens).toBe(230)
  })

  it('reads canonical Core metadata and legacy records without estimating absent usage or counting CLI usage', () => {
    createSession('core', 'F:/workspace')
    const core = encodeHarnessMessageToHbsDbMessage('core', { id: 'core-answer', role: 'assistant', createdAt: now - 3000, content: [{ type: 'text', text: 'Answer' }], metadata: createHbsHarnessCoreAssistantMetadata({ backendType: 'native_agent', modelId: 'model-one', providerMessageMetadata: { providerUsage: usage(300) } }) })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'core', message: { ...core, historySequence: 1 }, now })
    createSession('legacy', 'F:/workspace', false)
    insertProjection(message('legacy', 'legacy-answer', 80))
    insertProjection({ ...message('legacy', 'unknown-answer', 100), metadata: '{}' })
    insertProjection({ ...message('legacy', 'cli-answer', 9000), backendType: 'claude_code' })
    const result = readAgentUsageInDatabase(database, {}, now)
    expect(result.totalTokens).toBe(340)
    expect(result.unmeasuredRequests).toBe(1)
    expect(result.cachedInputTokens).toBe(40)
    expect(result.peakSessionTokens).toBe(280)
  })

  it('uses the same non-cache-read input plus output metric for totals, sessions and days', () => {
    createSession('long', 'F:/workspace'); createSession('large-context', 'F:/workspace')
    const add = (sessionId: string, id: string, inputTokens: number, cacheReadInputTokens: number, outputTokens: number) => {
      const value = { ...message(sessionId, id, inputTokens + outputTokens), metadata: JSON.stringify({ providerUsage: { ...usage(inputTokens + outputTokens), inputTokens, cacheReadInputTokens, outputTokens, cacheWriteInputTokens: 3000, reasoningTokens: 500, liveContextTokens: 999999, liveContextSemantics: 'current_request_input' } }) }
      appendSessionHistoryMessageSnapshot(database, { sessionId, message: value, now })
    }
    add('long', 'one', 100000, 90000, 2000)
    add('long', 'two', 105000, 95000, 3000)
    add('large-context', 'three', 200000, 190000, 1000)
    const result = readAgentUsageInDatabase(database, {}, now)
    expect(result.totalTokens).toBe(36000)
    expect(result.peakSessionTokens).toBe(25000)
    expect(result.days.at(-1)).toMatchObject({ totalTokens: 36000, measuredRequests: 3, active: true })
    expect(result.channels.reduce((sum, channel) => sum + channel.tokens, 0)).toBe(36000)
    expect(result.cacheMeasuredInputTokens).toBe(405000)
    expect(result.cachedInputTokens).toBe(375000)
  })

  it('counts each request once across step and terminal snapshots and respects request dates', () => {
    createSession('one', 'F:/workspace')
    const beforeMidnight = new Date(2026, 8, 7, 23, 59).getTime(), afterMidnight = new Date(2026, 8, 8, 0, 1).getTime()
    const first = { requestSequence: 1, providerRequestId: 'request-one', startedAt: beforeMidnight, provider: 'openai', model: 'first-model', inputTokens: 100, cacheReadInputTokens: 50, outputTokens: 10 }
    const second = { requestSequence: 2, providerRequestId: 'request-two', startedAt: afterMidnight, provider: 'openai', model: 'second-model', inputTokens: 200, cacheReadInputTokens: 150, outputTokens: 20 }
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: { ...message('one', 'step', 110, beforeMidnight), metadata: JSON.stringify({ providerUsage: { ...usage(110), requests: [first] } }) }, now })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'one', message: { ...message('one', 'terminal', 330, beforeMidnight), metadata: JSON.stringify({ providerUsage: { ...usage(330), scope: 'turn', requestSequence: 2, requests: [{ ...first, outputTokens: 15 }, second], cumulative: { inputTokens: 300, outputTokens: 35, cacheReadInputTokens: 200 } } }) }, now })
    const result = readAgentUsageInDatabase(database, {}, now)
    expect(result.totalTokens).toBe(135)
    expect(result.measuredRequests).toBe(2)
    expect(result.peakSessionTokens).toBe(135)
    expect(result.days.find(day => day.date === '2026-09-07')?.totalTokens).toBe(65)
    expect(result.days.find(day => day.date === '2026-09-08')?.totalTokens).toBe(70)
    expect(result.channels).toEqual([{ provider: 'openai', tokens: 135, requests: 2 }])
    expect(result.recent).toMatchObject({ requests: 2, topChannel: { provider: 'openai', requests: 2 }, topModel: { provider: 'openai', model: 'first-model', requests: 1 } })
  })

  it('keeps missing cache measurements unknown while counting actual activity and complete zero usage', () => {
    createSession('unknown', 'F:/workspace')
    const { cacheReadInputTokens: _cache, ...missingCache } = usage(80)
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'unknown', message: { ...message('unknown', 'unknown', 80), metadata: JSON.stringify({ providerUsage: missingCache }) }, now })
    let result = readAgentUsageInDatabase(database, {}, now)
    expect(result).toMatchObject({ totalTokens: null, peakSessionTokens: null, measuredRequests: 0, unmeasuredRequests: 1, sessionCount: 1, cachedInputTokens: null, cacheMeasuredInputTokens: null })
    expect(result.days.at(-1)).toMatchObject({ totalTokens: null, active: true, unmeasuredRequests: 1 })
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'unknown', message: { ...message('unknown', 'known-zero', 0), metadata: JSON.stringify({ providerUsage: { ...usage(0), inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } }) }, now })
    result = readAgentUsageInDatabase(database, {}, now)
    expect(result).toMatchObject({ totalTokens: 0, peakSessionTokens: 0, measuredRequests: 1, unmeasuredRequests: 1 })
    expect(result.days.at(-1)).toMatchObject({ totalTokens: 0, active: true, unmeasuredRequests: 1 })

    const { outputTokens: _out, ...missingOutput } = usage(120)
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'unknown', message: { ...message('unknown', 'missing-output', 120), metadata: JSON.stringify({ providerUsage: missingOutput }) }, now })
    result = readAgentUsageInDatabase(database, {}, now)
    expect(result).toMatchObject({ totalTokens: 0, measuredRequests: 1, unmeasuredRequests: 2, cachedInputTokens: 20, cacheMeasuredInputTokens: 110 })
  })

  it('uses only paired input and cache-read counts for the cache denominator of a mixed turn', () => {
    createSession('mixed', 'F:/workspace')
    const requests = [
      { requestSequence: 1, inputTokens: 2000, cacheReadInputTokens: 1800, outputTokens: 10 },
      { requestSequence: 2, inputTokens: 2000, outputTokens: 10 },
      { requestSequence: 3, cacheReadInputTokens: 400, outputTokens: 10 },
      { requestSequence: 4, inputTokens: 1000, cacheReadInputTokens: 0 },
    ]
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'mixed', now, message: {
      ...message('mixed', 'terminal', 4030), metadata: JSON.stringify({
        providerUsage: { ...usage(4030), scope: 'turn', requestSequence: 4, requests,
          cumulative: { inputTokens: 4000, cacheReadInputTokens: 2200, outputTokens: 30 } },
      }),
    } })
    expect(readAgentUsageInDatabase(database, {}, now)).toMatchObject({
      measuredRequests: 1, unmeasuredRequests: 3, cachedInputTokens: 1800, cacheMeasuredInputTokens: 3000,
    })
  })

  it('does not label intermediate Core tool-loop messages as requests without usage', () => {
    createSession('core', 'F:/workspace')
    for (const id of ['intermediate', 'terminal']) {
      const core = encodeHarnessMessageToHbsDbMessage('core', { id, role: 'assistant', createdAt: now - 1000, content: [{ type: 'text', text: 'Activity' }], metadata: createHbsHarnessCoreAssistantMetadata({ backendType: 'native_agent', modelId: 'model-one' }) })
      appendSessionHistoryMessageSnapshot(database, { sessionId: 'core', message: { ...core, historySequence: 1 }, now })
    }
    database.prepare('INSERT INTO hbs_harness_core_turns VALUES (?, ?)').run('core', 'terminal')
    const result = readAgentUsageInDatabase(database, {}, now)
    expect(result).toMatchObject({ totalTokens: null, unmeasuredRequests: 1, sessionCount: 1 })
    expect(result.days.at(-1)?.active).toBe(true)
  })

  it('includes recent requests in an old turn and merges historical models while ranking recent use by calls', () => {
    createSession('old-turn', 'F:/workspace')
    const old = new Date(2025, 0, 1).getTime()
    const request = { inputTokens: 80, cacheReadInputTokens: 50, outputTokens: 10 }
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'old-turn', message: { ...message('old-turn', 'terminal', 180, old), metadata: JSON.stringify({ providerUsage: { ...usage(180), scope: 'turn', requestSequence: 2, requests: [{ ...request, requestSequence: 1, startedAt: old }, { ...request, requestSequence: 2, startedAt: now - 1000 }] } }) }, now })
    expect(readAgentUsageInDatabase(database, {}, now)).toMatchObject({ totalTokens: 40, peakSessionTokens: 40, measuredRequests: 1, sessionCount: 1 })

    createSession('one', 'F:/one', false)
    createSession('other', 'F:/other', false)
    const boundary = new Date(2026, 7, 10).getTime()
    const add = (id: string, provider: string, model: string, timestamp: number, complete = true) => insertProjection({ ...message('one', id, 100, timestamp), metadata: JSON.stringify({ providerUsage: { ...usage(100), provider, model, ...(!complete ? { cacheReadInputTokens: undefined } : {}) } }) })
    add('retired', 'xai', 'retired-model', boundary - 1)
    add('boundary', 'xai', 'new-model', boundary)
    add('current', 'xai', 'new-model', now)
    for (let index = 0; index < 3; index++) add(`missing-${index}`, 'deepseek', 'small-model', now - 1000, false)
    insertProjection({ ...message('one', 'unattributed', 100), metadata: '{}' })
    insertProjection(message('other', 'outside-workspace', 500))
    const result = readAgentUsageInDatabase(database, { workspacePath: 'F:/one' }, now)
    expect(result.totalTokens).toBe(240)
    expect(result.channels).toEqual([{ provider: 'xai', tokens: 240, requests: 3 }])
    expect(result.recent).toEqual({ since: boundary, requests: 6, topChannel: { provider: 'deepseek', requests: 3 }, topModel: { provider: 'deepseek', model: 'small-model', requests: 3 } })
    expect(result.unmeasuredRequests).toBe(4)
    const late = readAgentUsageInDatabase(database, { workspacePath: 'F:/one' }, now + 31 * 86400000)
    expect(late.recent).toMatchObject({ requests: 0, topChannel: null, topModel: null })
    expect(late.channels).toEqual(result.channels)
  })
})

describe('background agent usage reader', () => {
  const loadModule = createRequire(import.meta.url)
  let directory: string
  let workerFile: string
  let Reader: typeof AgentUsageReader
  let reader: AgentUsageReader
  let database: Database.Database
  const databases: Database.Database[] = []
  let sequence = 0

  function fixture(): Database.Database {
    const db = new Database(path.join(directory, `usage-${++sequence}.db`))
    databases.push(db)
    db.pragma('journal_mode = WAL')
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT);
      CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT, content TEXT, backend_type TEXT, model_id TEXT, timestamp INTEGER, is_complete INTEGER, metadata TEXT, PRIMARY KEY (session_id, id));
      CREATE TABLE hbs_harness_core_turns (session_id TEXT, assistant_message_id TEXT);`)
    ensureSessionHistoryLineageSchema(db)
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run('one', JSON.stringify({ preferredWorkspacePath: 'F:/one' }))
    return db
  }
  function usage(tokens = 100) {
    return { source: 'test-provider', scope: 'request', provider: 'test', model: 'test', requestSequence: 1,
      usageEventSemantics: 'final_snapshot', rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning', totalTokenSemantics: 'input_plus_output',
      inputTokens: tokens, outputTokens: 10, totalTokens: tokens + 10, cacheReadInputTokens: 20 }
  }
  function add(db: Database.Database, id = 'one', tokens = 100) {
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'one', 'assistant', 'Answer', 'native_agent', 'test', Date.now() - 1000, 1,
      JSON.stringify({ providerUsage: usage(tokens) }))
  }

  beforeAll(async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    directory = await mkdtemp(path.join(parent, 'agent-usage-worker-'))
    await build({ entryPoints: {
      'agent-usage-reader': 'electron/services/persistence/agent-usage-reader.ts',
      'agent-usage-worker': 'electron/services/persistence/agent-usage-worker.ts',
    }, outdir: directory, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'silent' })
    workerFile = path.join(directory, 'agent-usage-worker.js')
    Reader = (loadModule(path.join(directory, 'agent-usage-reader.js')) as { AgentUsageReader: typeof AgentUsageReader }).AgentUsageReader
  })
  beforeEach(() => { reader = new Reader(); database = fixture(); add(database) })
  afterEach(async () => { await reader.dispose(); databases.splice(0).forEach(db => db.close()) })
  afterAll(async () => { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) })

  it('separates combined filters and invalidates reads in flight on a profile-wide clear', async () => {
    ensureAgentUsageLedger(database)
    const generation = agentUsageGeneration(database)
    const sample = {
      id: 'real', rootRunId: 'test', runId: 'test', executor: 'plugin', origin: 'secretary', packageId: 'canvas',
      mode: 'background', trigger: 'routine', kind: 'inference', evidence: 'observed', status: 'completed',
      workspacePath: null, startedAt: Date.now(), usage: usage(),
    } as const
    writeAgentUsageFact(database, generation, sample)
    const query = { workspace: 'unbound', trigger: 'routine', packageId: 'canvas', origin: 'secretary' } as const
    const result = reader.read(database, query)
    expect(reader.read(database, { ...query })).toBe(result)
    const other = reader.read(database, { ...query, origin: 'chat' })
    expect(other).not.toBe(result)
    expect(await result).toMatchObject({ totalTokens: 90, backgroundRequests: 1 })
    expect(await other).toMatchObject({ totalTokens: 0 })
    const inside = reader.read(database, { ...query, since: sample.startedAt, until: sample.startedAt + 1 })
    const summary = reader.read(database, { ...query, since: sample.startedAt, until: sample.startedAt + 1, summaryOnly: true })
    expect(inside).not.toBe(summary)
    expect(await summary).toMatchObject({ details: [], totalTokens: 90, days: [{ active: true, totalTokens: 90 }] })
    const outside = reader.read(database, { ...query, since: sample.startedAt - 1, until: sample.startedAt })
    expect((await inside).details).toHaveLength(1)
    expect((await outside).details).toHaveLength(0)
    const prior = reader.read(database, query)
    reader.clear(database)
    await expect(prior).rejects.toThrow('agent_usage_cleared')
    expect(writeAgentUsageFact(database, generation, sample)).toBe(false)
    expect(await reader.read(database)).toMatchObject({ totalTokens: 0, measuredRequests: 0 })
    expect(database.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(1)
    writeAgentUsageFact(database, agentUsageGeneration(database), { ...sample, id: 'next' })
    expect(await reader.read(database, query)).toMatchObject({ totalTokens: 90 })
  })

  it('loads the same durable statistics asynchronously, shares in-flight scope reads and observes live changes', async () => {
    const first = reader.read(database)
    expect(reader.read(database, { workspacePath: null })).toBe(first)
    let heartbeat = false
    const responsive = new Promise<void>(resolve => setImmediate(() => { heartbeat = true; resolve() }))
    const [snapshot] = await Promise.all([first, responsive])
    const expected = readAgentUsageInDatabase(database)
    expect(snapshot).toEqual({ ...expected, generatedAt: snapshot.generatedAt })
    expect(heartbeat).toBe(true)
    expect(await reader.read(database)).toEqual(snapshot)
    expect(await reader.read(database, { workspacePath: 'F:/missing' })).toMatchObject({ totalTokens: 0, sessionCount: 0 })

    add(database, 'two', 200)
    expect(await reader.read(database)).toMatchObject({ totalTokens: 280 })
    database.prepare('DELETE FROM messages WHERE id = ?').run('one')
    expect(await reader.read(database)).toMatchObject({ totalTokens: 190 })
    expect(database.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 1 })
  })

  it('keeps the calling event loop responsive during a warm-worker recalculation', async () => {
    await reader.read(database)
    database.prepare('INSERT INTO session_history_rollouts (rollout_id, session_id, operation_kind, created_at) VALUES (?, ?, ?, ?)').run('rollout', 'one', 'initial', Date.now())
    const insert = database.prepare('INSERT INTO session_history_entries VALUES (?, ?, ?, ?, ?, ?, ?)')
    database.transaction(() => {
      const content = 'retained history '.repeat(5000)
      for (let index = 0; index < 240; index++) insert.run('rollout', index, `history-${index}`, index + 1, 'message_snapshot_v2', JSON.stringify({ schemaVersion: 2,
        message: { id: `history-${index}`, role: 'assistant', timestamp: Date.now() - 1000, content, backendType: 'native_agent', metadata: JSON.stringify({ providerUsage: usage() }) } }), Date.now())
    })()
    let heartbeats = 0
    const timer = setInterval(() => { heartbeats++ }, 1)
    try {
      const pending = reader.read(database)
      database.prepare('UPDATE sessions SET metadata = metadata WHERE id = ?').run('one')
      expect(await pending).toMatchObject({ totalTokens: 21600 })
      expect(heartbeats).toBeGreaterThan(0)
    } finally { clearInterval(timer) }
  })

  it('retires old database requests on replacement, recovers from startup/query errors and settles on shutdown', async () => {
    const old = reader.read(database).catch(error => error as Error)
    const next = fixture(); add(next, 'new', 500)
    expect(await reader.read(next)).toMatchObject({ totalTokens: 490 })
    expect(await old).toEqual(new Error('agent_usage_database_changed'))

    await reader.dispose()
    reader = new Reader()
    await rename(workerFile, `${workerFile}.offline`)
    try { await expect(reader.read(database)).rejects.toThrow('Cannot find module') }
    finally { await rename(`${workerFile}.offline`, workerFile) }
    expect(await reader.read(database)).toMatchObject({ totalTokens: 90 })

    database.prepare('UPDATE sessions SET metadata = ?').run('invalid JSON')
    expect(await reader.read(database)).toMatchObject({ totalTokens: 90 })
    database.exec('ALTER TABLE hbs_harness_core_turns RENAME TO offline_turns')
    await expect(reader.read(database)).rejects.toThrow('no such table')
    database.exec('ALTER TABLE offline_turns RENAME TO hbs_harness_core_turns')
    expect(await reader.read(database)).toMatchObject({ totalTokens: 90 })

    const results = Promise.allSettled([reader.read(database), reader.read(database, { workspacePath: 'F:/one' })])
    await reader.dispose()
    expect(await results).toEqual([
      { status: 'rejected', reason: new Error('agent_usage_reader_closed') },
      { status: 'rejected', reason: new Error('agent_usage_reader_closed') },
    ])
    await expect(reader.read(database)).rejects.toThrow('agent_usage_reader_closed')
  })
})

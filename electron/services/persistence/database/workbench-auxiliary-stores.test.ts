// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  composerDraftKey,
  emptyComposerDraftBody,
  type ComposerDraftAsset,
  type ComposerDraftDocument,
  type ComposerDraftKey,
} from '@shared/chat/chatComposerDraft'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import { AgentTaskStore, type AgentTaskDocument } from './agent-task-store'
import {
  closeDatabase,
  createSession,
  deleteSession,
  deleteSessions,
  getDb,
  getSessionById,
  restoreSessionFromTrash,
  trashSession,
} from './app-database'
import {
  ChatComposerDraftStore,
  deleteSessionComposerDrafts,
  ensureChatComposerDraftSchema,
} from './chat-composer-draft-store'
import { ChatTurnControlStore, ensureChatTurnControlSchema } from './chat-turn-control-store'
import {
  clearSessionMessagesAndContextCompactionCheckpoints,
  CONTEXT_COMPACTION_CHECKPOINT_KIND,
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  ensureContextCompactionSessionSchema,
  initializeContextCompactionSessionHistoryState,
  invalidateContextCompactionCheckpointsFromSequence,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
} from './context-compaction-schema'
import {
  hashMainProviderUserContent,
  MainProviderUserContentProjectionError,
  MainProviderUserContentProjectionStore,
} from './main-provider-user-content-store'
import {
  appendSessionHistoryMessageSnapshot,
  initializeEmptySessionHistoryLineage,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import { ensureWorkbenchSchema } from './workbench-schema'

describe('context compaction schema and Main Provider user-content projections', () => {
  const databases: Database.Database[] = []

  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  function createCompactionDatabase(): Database.Database {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    database.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE messages (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
        PRIMARY KEY (session_id, id),
        UNIQUE (session_id, history_sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `)
    ensureContextCompactionSessionSchema(database)
    return database
  }

  function insertCompactionHistory(database: Database.Database, sessionId: string): void {
    database.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId)
    database.prepare(`
      INSERT INTO ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} (
        session_id, revision, next_sequence
      ) VALUES (?, 0, 2)
    `).run(sessionId)
    database.prepare('INSERT INTO messages (id, session_id, history_sequence) VALUES (?, ?, 1)')
      .run(`message-${sessionId}`, sessionId)
    database.prepare(`
      INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
        session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
        created_at, updated_at, checkpoint_kind, prefix_end_sequence,
        prefix_end_message_id, source_history_revision, projection_key
      ) VALUES (?, ?, NULL, ?, ?, 1, 1, ?, 1, ?, 0, 'default')
    `).run(
      sessionId,
      `segment-${sessionId}`,
      '{}',
      2,
      CONTEXT_COMPACTION_CHECKPOINT_KIND,
      `message-${sessionId}`,
    )
  }

  function countRows(
    database: Database.Database,
    table: 'messages' | typeof CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
    sessionId: string,
  ): number {
    const row = database.prepare(`
      SELECT COUNT(*) AS count FROM ${table} WHERE session_id = ?
    `).get(sessionId) as { count: number }
    return row.count
  }

  function createProjectionDatabase(): Database.Database {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    ensureWorkbenchSchema(database)
    database.transaction(() => {
      database.prepare(`
        INSERT INTO sessions (id, title, created_at, updated_at, message_count)
        VALUES ('session-1', 'Projection test', 1, 1, 0)
      `).run()
      database.prepare(`
        INSERT INTO session_security_instances (session_id, instance_id)
        VALUES ('session-1', '00000000000000000000000000000001')
      `).run()
      initializeContextCompactionSessionHistoryState(database, 'session-1')
      initializeEmptySessionHistoryLineage(database, { sessionId: 'session-1', now: 1 })
      appendSessionHistoryMessageSnapshot(database, {
        sessionId: 'session-1',
        message: {
          id: 'user-1',
          sessionId: 'session-1',
          role: 'user',
          content: 'user supplied text',
          timestamp: 1,
          historySequence: 1,
          isComplete: true,
        },
        now: 1,
      })
      rebuildCompletedMessageProjectionFromCurrentRollout(database, 'session-1')
      database.prepare(`
        UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        SET revision = 1, next_sequence = 2
        WHERE session_id = 'session-1'
      `).run()
      database.prepare("UPDATE sessions SET message_count = 1 WHERE id = 'session-1'").run()
    })()
    return database
  }

  function commitInput(expectedHistoryRevision = 1) {
    return {
      sessionId: 'session-1',
      messageId: 'user-1',
      historySequence: 1,
      expectedHistoryRevision,
      expectedPersistedContent: 'user supplied text',
      summarySafeContent: 'user supplied text with quote context',
      providerContent: [
        'user supplied text with quote context',
        '<runtime_context_hydration authority="host">canonical</runtime_context_hydration>',
      ].join('\n'),
      now: 10,
    } as const
  }

  it('clears messages and compaction authority atomically and rolls back on failure', () => {
    const database = createCompactionDatabase()
    insertCompactionHistory(database, 'session-1')
    insertCompactionHistory(database, 'session-2')

    clearSessionMessagesAndContextCompactionCheckpoints(database, 'session-1')

    expect(countRows(database, 'messages', 'session-1')).toBe(0)
    expect(countRows(database, CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE, 'session-1')).toBe(0)
    expect(countRows(database, 'messages', 'session-2')).toBe(1)
    expect(countRows(database, CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE, 'session-2')).toBe(1)

    database.exec(`
      CREATE TRIGGER reject_message_clear
      BEFORE DELETE ON messages
      WHEN old.session_id = 'session-2'
      BEGIN
        SELECT RAISE(ABORT, 'message clear rejected');
      END;
    `)
    expect(() => {
      clearSessionMessagesAndContextCompactionCheckpoints(database, 'session-2')
    }).toThrow('message clear rejected')
    expect(countRows(database, 'messages', 'session-2')).toBe(1)
    expect(countRows(database, CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE, 'session-2')).toBe(1)
  })

  it('scopes Provider projections by session for forked messages and invalidates only covering checkpoints', () => {
    const database = createCompactionDatabase()
    database.exec(`
      INSERT INTO sessions (id) VALUES ('source'), ('branch');
      INSERT INTO messages (id, session_id, history_sequence) VALUES
        ('shared-message', 'source', 1),
        ('shared-message', 'branch', 1);
    `)
    const insertProjection = database.prepare(`
      INSERT INTO ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} (
        session_id, message_id, history_sequence, schema_version, projection_key,
        persisted_content_hash, summary_safe_content, summary_safe_content_hash,
        provider_content, provider_content_hash, created_at, updated_at
      ) VALUES (?, 'shared-message', 1, 1, 'v1', 'raw', 'safe', 'safe-hash',
        'provider', 'provider-hash', 1, 1)
    `)
    insertProjection.run('source')
    insertProjection.run('branch')
    expect(database.prepare(`
      SELECT session_id AS sessionId, message_id AS messageId
      FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
      ORDER BY session_id ASC
    `).all()).toEqual([
      { sessionId: 'branch', messageId: 'shared-message' },
      { sessionId: 'source', messageId: 'shared-message' },
    ])

    const insertSegment = database.prepare(`
      INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
        session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
        created_at, updated_at, checkpoint_kind, prefix_end_sequence,
        prefix_end_message_id, source_history_revision, projection_key
      ) VALUES (?, ?, NULL, ?, ?, 1, 1, ?, ?, ?, 0, 'default')
    `)
    insertSegment.run('source', 'older', '{}', 2, CONTEXT_COMPACTION_CHECKPOINT_KIND, 2, 'm2')
    insertSegment.run('source', 'newer', '{}', 2, CONTEXT_COMPACTION_CHECKPOINT_KIND, 5, 'm5')
    expect(invalidateContextCompactionCheckpointsFromSequence(database, 'source', 4)).toBe(1)
    expect(database.prepare(`
      SELECT segment_id AS segmentId
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ?
    `).all('source')).toEqual([{ segmentId: 'older' }])
  })

  it('commits exact projection bytes, invalidates covering checkpoints, and survives restart', () => {
    const database = createProjectionDatabase()
    database.prepare(`
      INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
        session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
        created_at, updated_at, checkpoint_kind, prefix_end_sequence,
        prefix_end_message_id, source_history_revision, projection_key
      ) VALUES ('session-1', 'checkpoint', NULL, '{}', 2, 1, 1, 'history-replacement', 1, 'user-1', 1, 'v5')
    `).run()

    const firstStore = new MainProviderUserContentProjectionStore(() => database)
    const committed = firstStore.commitVerified(commitInput())

    expect(committed.changed).toBe(true)
    expect(committed.historyRevision).toBe(2)
    expect(committed.record.providerContent).toBe(commitInput().providerContent)
    expect(committed.record.providerContentHash)
      .toBe(hashMainProviderUserContent(commitInput().providerContent))
    expect(database.prepare(`
      SELECT COUNT(*) AS count
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = 'session-1'
    `).get()).toEqual({ count: 0 })
    expect(database.prepare(`
      SELECT revision, next_sequence AS nextSequence
      FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      WHERE session_id = 'session-1'
    `).get()).toEqual({ revision: 2, nextSequence: 2 })

    const restartedStore = new MainProviderUserContentProjectionStore(() => database)
    const loaded = restartedStore.loadVerifiedForMessages([{
      id: 'user-1',
      sessionId: 'session-1',
      role: 'user',
      content: 'user supplied text',
      historySequence: 1,
    }])
    expect(loaded.get('user-1')).toEqual(committed.record)

    const unchanged = restartedStore.commitVerified(commitInput(2))
    expect(unchanged.changed).toBe(false)
    expect(unchanged.historyRevision).toBe(2)
  })

  it.each([
    ['stale revision', { expectedHistoryRevision: 2 }],
    ['wrong sequence', { historySequence: 2 }],
    ['wrong raw content', { expectedPersistedContent: 'different' }],
  ])('rolls back an invalid %s projection binding', (_label, override) => {
    const database = createProjectionDatabase()
    const store = new MainProviderUserContentProjectionStore(() => database)

    expect(() => store.commitVerified({ ...commitInput(), ...override }))
      .toThrow(MainProviderUserContentProjectionError)
    expect(database.prepare(`
      SELECT COUNT(*) AS count FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
    `).get()).toEqual({ count: 0 })
    expect(database.prepare(`
      SELECT revision FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      WHERE session_id = 'session-1'
    `).get()).toEqual({ revision: 1 })
  })

  it('keeps committed projections immutable, rejects corruption, and cascades on session deletion', () => {
    const database = createProjectionDatabase()
    const store = new MainProviderUserContentProjectionStore(() => database)
    store.commitVerified(commitInput())

    expect(() => store.commitVerified({
      ...commitInput(2),
      providerContent: 'rewritten old prefix',
    })).toThrow('immutable')
    expect(store.loadVerifiedForRefs({
      sessionId: 'session-1',
      refs: [{ messageId: 'user-1', historySequence: 1 }],
    }).get('user-1')?.providerContent).toBe(commitInput().providerContent)

    database.prepare(`
      UPDATE ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
      SET provider_content_hash = ?
      WHERE message_id = 'user-1'
    `).run(`sha256:${'0'.repeat(64)}`)
    expect(() => store.loadVerifiedForRefs({
      sessionId: 'session-1',
      refs: [{ messageId: 'user-1', historySequence: 1 }],
    })).toThrow('integrity validation')

    database.prepare("DELETE FROM sessions WHERE id = 'session-1'").run()
    expect(database.prepare(`
      SELECT COUNT(*) AS count FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
    `).get()).toEqual({ count: 0 })
  })
})

describe('durable agent task store', () => {
  const databases: Database.Database[] = []

  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  function fixture() {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('root')")
    const store = new AgentTaskStore(() => database)
    store.initialize()
    const task: AgentTaskDocument = {
      version: 1,
      id: 'task',
      rootSessionId: 'root',
      parentSessionId: 'root',
      parentTurnId: 'turn',
      spawnCallId: 'call',
      childSessionId: 'child',
      title: 'Inspect',
      prompt: 'Inspect files',
      provider: 'deepseek',
      createdAt: 1,
      updatedAt: 1,
      revision: 0,
      spawnKey: 'invocation',
      spawnDigest: 'digest',
      settings: { provider: 'deepseek', thinkingTier: 'mid' },
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 },
      executions: [{ id: 'execution', requestId: 'request', prompt: 'Inspect files', status: 'queued', createdAt: 1 }],
      deliveries: [],
      samples: [],
    }
    return { database, store, task }
  }

  it('round-trips Core usage scope, cache read/write, and reasoning counts while retaining unsupported future records', () => {
    const { database, store, task } = fixture()
    store.insert(task)
    const usage = {
      inputTokens: 100,
      outputTokens: 60,
      totalTokens: 160,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 20,
      reasoningOutputTokens: 35,
      inputTokensScope: 'billing' as const,
      requestInputTokens: 50,
    }
    const executionUsage = {
      inputTokens: 100,
      outputTokens: 60,
      totalTokens: 160,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 20,
      reasoningOutputTokens: 35,
    }
    store.update(task.id, current => ({
      ...current,
      executions: current.executions.map(ex => ({ ...ex, status: 'completed', usage: executionUsage })),
      samples: [{ executionId: 'execution', requestId: 'sample', kind: 'answer', finished: true, usage }],
    }))
    const reopened = new AgentTaskStore(() => database)
    expect(reopened.get(task.id)?.samples[0].usage).toEqual(usage)
    expect(reopened.get(task.id)?.executions[0].usage).toEqual(executionUsage)

    store.update(task.id, current => ({
      ...current,
      executions: current.executions.map(ex => ({ ...ex, usage: { inputTokens: 40, outputTokens: 10, reasoningOutputTokens: 6 } })),
      samples: [{ executionId: 'execution', requestId: 'sample', kind: 'answer', finished: true, usage: { inputTokens: 40, outputTokens: 10, reasoningOutputTokens: 6 } }],
    }))
    const partial = new AgentTaskStore(() => database).get(task.id)!
    expect(partial.samples[0].usage).toEqual({ inputTokens: 40, outputTokens: 10, reasoningOutputTokens: 6 })
    expect(partial.samples[0].usage?.cacheWriteInputTokens).toBeUndefined()
    expect(partial.executions[0].usage?.cachedInputTokens).toBeUndefined()

    const future = JSON.stringify({ executionId: 'execution', requestId: 'sample', kind: 'answer', finished: true, usage: { ...usage, futureMetric: 1 } })
    database.prepare('UPDATE agent_execution_samples SET sample_json = ? WHERE task_id = ?').run(future, task.id)
    const updatedWithFutureMetric = reopened.update(task.id, current => ({ ...current, title: 'Changed' }))
    expect((updatedWithFutureMetric.samples[0].usage as Record<string, unknown>).futureMetric).toBe(1)
  })

  it('creates the sample journal and task atomically and enforces spawn and identity invariants', () => {
    const { database, store, task } = fixture()
    database.exec("CREATE TEMP TRIGGER reject_state BEFORE INSERT ON agent_task_sampling_state BEGIN SELECT RAISE(ABORT,'rollback'); END")
    expect(() => store.insert(task)).toThrow('rollback')
    expect(store.get(task.id)).toBeUndefined()
    database.exec('DROP TRIGGER reject_state')

    const sample = { executionId: 'execution', requestId: 'sample', kind: 'answer' as const, finished: true, usage: { totalTokens: 4 } }
    store.insert({ ...task, samples: [sample] })
    expect(JSON.parse(database.prepare('SELECT document_json FROM agent_tasks').pluck().get() as string).samples).toEqual([])
    expect(store.get(task.id)?.samples).toEqual([sample])
    expect(database.prepare('SELECT count(*) FROM agent_task_sampling_state').pluck().get()).toBe(1)

    expect(() => store.insert({ ...task, id: 'other', childSessionId: 'other-child' })).toThrow()
    expect(store.list('root')).toHaveLength(1)

    store.updateExecution(task.id, 'execution', execution => ({ ...execution, status: 'completed', result: 'Found two files', finishedAt: 4 }), 4)
    const reopened = new AgentTaskStore(() => database)
    expect(reopened.findSpawn('invocation')?.executions[0]).toMatchObject({ result: 'Found two files', status: 'completed' })
    expect(reopened.findChild('child')?.id).toBe('task')
    expect(reopened.get('task')?.revision).toBe(1)

    expect(() => store.update('task', current => ({ ...current, rootSessionId: 'different' }))).toThrow('agent_task_identity_changed')
    expect(store.get('task')?.rootSessionId).toBe('root')
  })

  it('leaves future schema versions untouched while tolerating version 1 extension fields and isolating damaged rows in list()', () => {
    const { database, store, task } = fixture()
    store.insert(task)
    const v1WithExtension = JSON.stringify({ ...task, futureOwnership: 'retain-me' })
    database.prepare('UPDATE agent_tasks SET document_json = ? WHERE id = ?').run(v1WithExtension, task.id)
    expect((store.get('task') as unknown as Record<string, unknown>).futureOwnership).toBe('retain-me')

    const v2Json = JSON.stringify({ ...task, version: 2 })
    database.prepare('UPDATE agent_tasks SET document_json = ? WHERE id = ?').run(v2Json, task.id)
    expect(() => store.update('task', current => ({ ...current, title: 'Changed' }))).toThrow('agent_task_storage_unsupported')
    expect(database.prepare('SELECT document_json AS json FROM agent_tasks WHERE id = ?').get(task.id)).toEqual({ json: v2Json })

    store.insert({ ...task, id: 'healthy-task', childSessionId: 'child-2', spawnKey: 'invocation-2' })
    expect(store.list('root').map(item => item.id)).toEqual(['healthy-task'])
  })
})

describe('chat composer draft store and session trash/deletion lifecycle', () => {
  const key: ComposerDraftKey = { scope: 'main', sessionId: 'a' }
  const document = (text: string): ComposerDraftDocument => ({
    version: 1,
    textRevision: 0,
    body: { ...emptyComposerDraftBody(), text },
  })
  let db: Database.Database
  let store: ChatComposerDraftStore

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec("PRAGMA foreign_keys = ON; CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('a'), ('b')")
    ensureChatComposerDraftSchema(db)
    store = new ChatComposerDraftStore(() => db)
  })

  afterEach(() => {
    db.close()
  })

  it('rejects stale revisions, retries idempotently, binds provisional drafts, and preserves unsupported records', () => {
    const request = { type: 'write' as const, key, expectedRevision: 0, mutationId: 'first', document: document('draft'), assets: [] }
    expect(store.request(request)).toMatchObject({ ok: true, record: { revision: 1 } })
    expect(store.request(request)).toMatchObject({ ok: true, record: { revision: 1 } })
    expect(store.request({ ...request, mutationId: 'stale', document: document('old') })).toMatchObject({ ok: false, error: 'composer_draft_conflict' })
    expect(store.request({ type: 'read', key })).toMatchObject({ ok: true, record: { document: document('draft') } })

    const fresh: ComposerDraftKey = { scope: 'main', sessionId: null }
    store.request({ type: 'write', key: fresh, expectedRevision: 0, mutationId: 'new', document: document('new draft'), assets: [] })
    expect(store.request({ type: 'bind', key: fresh, sessionId: 'a', expectedRevision: 1, targetRevision: 1, mutationId: 'bind' })).toMatchObject({ ok: false, error: 'composer_draft_bind_conflict' })
    expect(store.request({ type: 'bind', key: fresh, sessionId: 'b', expectedRevision: 1, targetRevision: 0, mutationId: 'bind' })).toMatchObject({ ok: true, record: { document: document('new draft') } })
    expect(store.request({ type: 'bind', key: fresh, sessionId: 'b', expectedRevision: 1, targetRevision: 0, mutationId: 'bind' })).toMatchObject({ ok: true, record: { sessionId: 'b', document: document('new draft') } })
    expect(store.request({ type: 'read', key: fresh })).toMatchObject({ ok: true, record: { document: { ...document(''), textRevision: 1 } } })

    db.prepare('UPDATE chat_composer_drafts SET document_json = ? WHERE draft_key = ?').run('{"version":99,"valuable":"keep"}', composerDraftKey(key))
    expect(() => store.request({ type: 'write', key, expectedRevision: 1, mutationId: 'overwrite', document: document(''), assets: [] })).toThrow('composer_draft_storage_unsupported')
    expect(db.prepare('SELECT document_json AS json FROM chat_composer_drafts WHERE draft_key = ?').get(composerDraftKey(key))).toEqual({ json: '{"version":99,"valuable":"keep"}' })
  })

  it('reconciles durable acceptance and accepted attachments while preserving newer input and displaced ordinary drafts', () => {
    const requestAsset = { id: 'request', kind: 'submission' as const, json: '{}' }
    const saved = document('original ordinary').body
    const pending: ComposerDraftDocument = {
      ...document('new typing during admission'),
      textRevision: 1,
      edit: { messageId: 'old-message', stash: saved },
      submission: { textRevision: 0, requestId: 'send', messageId: 'new-message', requestAssetId: 'request', body: document('submitted edit').body, editStash: saved },
    }
    store.request({ type: 'write', key, expectedRevision: 0, mutationId: 'pending', document: pending, assets: [requestAsset] })
    const restarted = new ChatComposerDraftStore(() => db, () => true)
    const result = restarted.request({ type: 'read', key })
    expect(result).toMatchObject({ ok: true, record: { document: { body: { text: 'new typing during admission' }, saved: { text: 'original ordinary' } } } })
    if (!result.ok) throw new Error(result.error)
    expect(result.record.document.edit).toBeUndefined()
    expect(result.record.document.submission).toBeUndefined()

    const keyB: ComposerDraftKey = { scope: 'main', sessionId: 'b' }
    const attachment = { id: 'file', kind: 'attachment' as const, json: '{}' }
    const pendingAsset = { id: 'pending', kind: 'submission' as const, json: '{}' }
    store.request({
      type: 'write',
      key: keyB,
      expectedRevision: 0,
      mutationId: 'pending-att',
      assets: [attachment, pendingAsset],
      document: {
        ...document('later text'),
        textRevision: 1,
        body: { ...document('later text').body, attachments: ['file'] },
        submission: { textRevision: 0, requestId: 'send', messageId: 'user', requestAssetId: 'pending', body: { ...document('original').body, attachments: ['file'] } },
      },
    })
    const restored = new ChatComposerDraftStore(() => db, () => true).request({ type: 'read', key: keyB })
    expect(restored).toMatchObject({ ok: true, record: { document: { body: { text: 'later text', attachments: [] } } }, assets: [] })
  })

  it.each(['old-queue-item', 'newer-edit'])('reconciles a lost queue acknowledgement without clearing an unrelated edit (%s)', queueEditId => {
    store.request({
      type: 'write',
      key,
      expectedRevision: 0,
      mutationId: 'queue-submit',
      assets: [{ id: 'request', kind: 'submission', json: JSON.stringify({ request: { type: 'enqueue', editId: 'old-queue-item', send: { requestId: 'accepted' } } }) }],
      document: {
        ...document('later text'),
        textRevision: 1,
        queueEditId,
        submission: { textRevision: 0, requestId: 'accepted', messageId: 'accepted-user', requestAssetId: 'request', body: document('sent text').body },
      },
    })
    const restored = new ChatComposerDraftStore(() => db, () => true).request({ type: 'read', key })
    expect(restored).toMatchObject({ ok: true, record: { document: { body: { text: 'later text' } } } })
    if (!restored.ok) throw new Error(restored.error)
    expect(restored.record.document.queueEditId).toBe(queueEditId === 'newer-edit' ? 'newer-edit' : undefined)
  })

  it('recovers readable text when an attachment is missing and moves retained revisions with provisional drafts', () => {
    const draft = { ...document('recover this text'), body: { ...emptyComposerDraftBody(), text: 'recover this text', attachments: ['good', 'missing'] } }
    const good = { id: 'good', kind: 'attachment' as const, json: '{}' }
    store.request({ type: 'write', key, expectedRevision: 0, mutationId: 'first', document: draft, assets: [good, { ...good, id: 'missing' }] })
    db.pragma('foreign_keys = OFF')
    db.prepare('DELETE FROM chat_composer_draft_assets WHERE id = ?').run('missing')
    db.pragma('foreign_keys = ON')
    expect(store.request({ type: 'read', key })).toMatchObject({ ok: true, record: { revision: 1, document: draft }, assets: [good] })
    expect(db.prepare('SELECT asset_id FROM chat_composer_draft_asset_refs ORDER BY asset_id').all()).toEqual([{ asset_id: 'good' }, { asset_id: 'missing' }])

    const provisional: ComposerDraftKey = { scope: 'main', sessionId: null }
    const keyB: ComposerDraftKey = { scope: 'main', sessionId: 'b' }
    const retain = (owner: ComposerDraftKey, id: string, next: string) => {
      const original = document(id)
      original.body.attachments = [id]
      store.request({
        type: 'write',
        key: owner,
        expectedRevision: 0,
        mutationId: `old-${id}`,
        document: original,
        assets: [{ id, kind: 'attachment', json: '{}' }],
      })
      db.prepare('UPDATE chat_composer_draft_assets SET json = ? WHERE id = ?').run('unreadable bytes', id)
      store.request({
        type: 'write',
        key: owner,
        expectedRevision: 1,
        mutationId: `new-${id}`,
        document: document(next),
        assets: [],
        retainUnrecoveredRevision: true,
      })
    }
    retain(provisional, 'provisional', 'healthy text')
    retain(keyB, 'bound', '')
    const bind = { type: 'bind' as const, key: provisional, sessionId: 'b', expectedRevision: 2, targetRevision: 2, mutationId: 'bind' }
    expect(store.request(bind)).toMatchObject({ ok: true, record: { document: document('healthy text') } })
    expect(store.request(bind)).toMatchObject({ ok: true, record: { revision: 3 } })
    expect(db.prepare('SELECT draft_key AS owner, source_draft_key AS source, revision FROM chat_composer_draft_unrecovered_revisions ORDER BY source_draft_key').all()).toEqual([
      { owner: composerDraftKey(keyB), source: composerDraftKey(keyB), revision: 1 },
      { owner: composerDraftKey(keyB), source: composerDraftKey(provisional), revision: 1 },
    ])
    deleteSessionComposerDrafts(db, 'b')
    expect(db.prepare('SELECT * FROM chat_composer_draft_unrecovered_revisions').all()).toEqual([])
  })

  it.each([false, true])('preserves a newer A→B→A edit identity across Host restart (replacement=%s)', replacement => {
    const saved = document('ordinary stash').body
    store.request({
      type: 'write',
      key,
      expectedRevision: 0,
      mutationId: 'pending',
      assets: [{ id: 'request', kind: 'submission', json: '{}' }],
      document: {
        ...document('A'),
        textRevision: 3,
        ...(replacement ? { edit: { messageId: 'old', stash: saved } } : {}),
        submission: {
          textRevision: 1,
          requestId: 'send',
          messageId: 'user',
          requestAssetId: 'request',
          body: document('A').body,
          ...(replacement ? { editStash: saved, editMessageId: 'old' } : {}),
        },
      },
    })
    const restored = new ChatComposerDraftStore(() => db, () => true).request({ type: 'read', key })
    expect(restored).toMatchObject({ ok: true, record: { document: { textRevision: 3, body: { text: 'A' } } } })
    if (replacement) expect(restored).toMatchObject({ record: { document: { saved: { text: 'ordinary stash' } } } })
  })

  it('retires orphaned edits whose target message was archived and saves text without rewriting retained assets', () => {
    const stashed = document('earlier unsent draft').body
    store.request({
      type: 'write',
      key,
      expectedRevision: 0,
      mutationId: 'orphan-edit',
      assets: [],
      document: {
        ...document('new follow-up typed after crash'),
        textRevision: 12,
        edit: { messageId: 'archived-user-msg', stash: stashed },
      },
    })
    const restarted = new ChatComposerDraftStore(
      () => db,
      () => false,
      (_sessionId, messageId) => messageId === 'archived-user-msg'
        ? { existsInMessages: false, committedReplacementText: 'already committed replacement' }
        : { existsInMessages: true },
    )
    const result = restarted.request({ type: 'read', key })
    expect(result).toMatchObject({
      ok: true,
      record: {
        revision: 2,
        document: {
          textRevision: 12,
          body: { text: 'new follow-up typed after crash' },
          saved: { text: 'earlier unsent draft' },
        },
      },
    })
    if (!result.ok) throw new Error(result.error)
    expect(result.record.document.edit).toBeUndefined()

    store.request({
      type: 'write',
      key: { scope: 'main', sessionId: 'b' },
      expectedRevision: 0,
      mutationId: 'orphan-duplicate',
      assets: [],
      document: {
        ...document('already committed replacement'),
        textRevision: 4,
        edit: { messageId: 'archived-user-msg', stash: stashed },
      },
    })
    const duplicateResult = restarted.request({ type: 'read', key: { scope: 'main', sessionId: 'b' } })
    expect(duplicateResult).toMatchObject({
      ok: true,
      record: { document: { body: { text: 'earlier unsent draft' } } },
    })
    if (!duplicateResult.ok) throw new Error(duplicateResult.error)
    expect(duplicateResult.record.document.edit).toBeUndefined()

    const attachment = { id: 'shared', kind: 'attachment' as const, json: JSON.stringify({ content: 'x'.repeat(1024 * 1024) }) }
    const doc = (text: string) => ({ ...document(text), body: { ...document(text).body, attachments: [attachment.id] } })
    store.request({ type: 'write', key, expectedRevision: 2, mutationId: 'create', document: doc('a'), assets: [attachment] })
    db.exec(`CREATE TEMP TRIGGER retain_ref_before_delete BEFORE DELETE ON chat_composer_draft_asset_refs
      BEGIN SELECT RAISE(ABORT,'unexpected retained reference rewrite'); END;`)
    expect(store.request({ type: 'write', key, expectedRevision: 3, mutationId: 'text', document: doc('b'), assets: [] }).ok).toBe(true)
    for (const table of ['chat_composer_draft_asset_refs', 'chat_composer_draft_unrecovered_asset_refs']) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE asset_id=?`).all('shared') as { detail: string }[]
      expect(plan.some(entry => entry.detail.includes('SEARCH') && entry.detail.includes('asset_id=?'))).toBe(true)
    }
  })
})

describe('app database composer draft lifecycle across trash and deletion', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  const sharedAsset: ComposerDraftAsset = {
    id: 'shared-attachment',
    kind: 'attachment',
    json: JSON.stringify({ name: 'note.txt', content: '保留附件正文' }),
  }

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(artifactRoot, 'composer-draft-lifecycle-'))
  })

  afterEach(async () => {
    await closeDatabase()
    if (!path.resolve(storage.root).startsWith(`${artifactRoot}${path.sep}`)) {
      throw new Error('Unexpected test artifact location')
    }
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function saveDraft(id: string, asset = sharedAsset): void {
    createSession({ id, title: id, createdAt: 1, updatedAt: 1 })
    const result = new ChatComposerDraftStore(getDb).request({
      type: 'write',
      key: { scope: 'main', sessionId: id },
      expectedRevision: 0,
      mutationId: `write-${id}`,
      document: { version: 1, textRevision: 0, body: { ...emptyComposerDraftBody(), text: `草稿 ${id}`, attachments: [asset.id] } },
      assets: [asset],
    })
    expect(result.ok).toBe(true)
  }

  it('retains drafts across trash/reopen/restore, deletes unreferenced assets, and rolls back failed deletions', async () => {
    saveDraft('session')
    const before = new ChatComposerDraftStore(getDb).request({ type: 'read', key: { scope: 'main', sessionId: 'session' } })
    trashSession('session')
    await closeDatabase()
    expect(new ChatComposerDraftStore(getDb).request({ type: 'read', key: { scope: 'main', sessionId: 'session' } })).toEqual(before)
    restoreSessionFromTrash('session:session')
    expect(getSessionById('session')?.metadata?.trashKind).toBeUndefined()
    expect(new ChatComposerDraftStore(getDb).request({ type: 'read', key: { scope: 'main', sessionId: 'session' } })).toEqual(before)

    saveDraft('one')
    saveDraft('two')
    saveDraft('three', { ...sharedAsset, id: 'only-three' })
    deleteSession('one')
    expect(getDb().prepare('SELECT id FROM chat_composer_draft_assets ORDER BY id').all()).toEqual([
      { id: 'only-three' },
      { id: 'shared-attachment' },
    ])
    deleteSessions(['two', 'three'])
    expect(getDb().prepare('SELECT session_id FROM chat_composer_drafts').all()).toEqual([{ session_id: 'session' }])

    const future = '{"version":999,"unrecognized":"keep these bytes"}'
    getDb().prepare('UPDATE chat_composer_drafts SET document_json = ? WHERE session_id = ?').run(future, 'session')
    trashSession('session')
    restoreSessionFromTrash('session:session')
    getDb().exec("CREATE TRIGGER reject_test_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END")
    expect(() => deleteSession('session')).toThrow('test deletion failure')
    expect(getDb().prepare('SELECT document_json FROM chat_composer_drafts WHERE session_id = ?').get('session')).toEqual({ document_json: future })
    expect(getDb().prepare('SELECT id FROM chat_composer_draft_assets').all()).toEqual([{ id: 'shared-attachment' }])
  })
})

describe('durable chat turn control store', () => {
  const databases: Database.Database[] = []

  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  function fixture() {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s')")
    ensureChatTurnControlSchema(database)
    return { database, store: new ChatTurnControlStore(() => database) }
  }

  it('retains damaged isolation envelopes and malformed/duplicate entries without releasing their identities', () => {
    const { database, store } = fixture()
    const rawItem = { id: 'unreadable-request', send: { requestId: 'original-request', userTurn: { messageId: 'original-user', displayContent: 'Kept text' } } }
    const damaged = { id: 'older-isolation', raw: rawItem, reason: 'future-recovery-format', extra: { keep: true } }
    const input = { ...store.read('s'), isolatedQueue: [damaged, null], goalStorageIssue: { future: true } }
    database.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 0, JSON.stringify(input))
    const loaded = store.read('s')
    expect(loaded.isolatedQueue?.map(item => item.raw)).toEqual([damaged, null])
    expect(loaded.goalStorageIssue?.raw).toEqual({ goalStorageIssue: { future: true } })
    expect(store.isolatedView(loaded)?.[0].content).toBe('Kept text')
    expect(() => store.assertAvailableIdentity(loaded, 'original-request', 'new-user')).toThrow('item_unavailable')
    expect(() => store.assertAvailableIdentity(loaded, 'new-request', 'original-user')).toThrow('item_unavailable')
    const saved = store.write(loaded, 0)
    expect(new ChatTurnControlStore(() => database).read('s')).toEqual(saved)

    const { database: db2, store: store2 } = fixture()
    const queue = [null, { id: 'duplicate', future: { keep: true } }, { id: 'duplicate', send: { requestId: 'other', userTurn: { messageId: 'u' } } }]
    const raw = JSON.stringify({ ...store2.read('s'), queue })
    db2.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 0, raw)
    const loaded2 = store2.read('s')
    expect(loaded2.queue).toEqual([])
    expect(loaded2.isolatedQueue?.map(item => item.raw)).toEqual(queue)
    expect(new Set(loaded2.isolatedQueue?.map(item => item.id)).size).toBe(3)
    expect(db2.prepare('SELECT document_json FROM chat_turn_control').pluck().get()).toBe(raw)
    const saved2 = store2.write(loaded2, 0)
    expect(new ChatTurnControlStore(() => db2).read('s')).toEqual(saved2)
    expect(() => store2.assertAvailableIdentity(saved2, 'other', 'fresh')).toThrow('item_unavailable')
    expect(() => store2.assertAvailableIdentity(saved2, 'fresh', 'u')).toThrow('item_unavailable')
    expect(() => store2.write(loaded2, 0)).toThrow('conflict')
  })

  it('preserves pre-Goal and old Goal records while round-tripping new observed activity', () => {
    const { database, store } = fixture()
    const legacy = {
      ...store.read('s'),
      goals: {
        currentId: 'g',
        records: [{
          id: 'g',
          sessionId: 's',
          text: 'Goal',
          sourceMessageId: 'u',
          creationDigest: 'legacy',
          status: 'paused' as const,
          createdAt: 1,
          updatedAt: 2,
          activatedAt: 1,
          intentRevision: 0,
          dismissed: false,
          initialPending: false,
          resumeRequested: false,
          works: [{
            id: 'w',
            startedAt: 1,
            lastObservedAt: 2,
            finishedAt: 2,
            status: 'completed' as const,
            requests: [{ id: 'r', kind: 'answer' as const, finished: true }],
          }],
        }],
      },
    }
    const raw = JSON.stringify(legacy)
    database.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 0, raw)
    const loaded = store.read('s')
    expect(loaded.goals?.records[0]?.works[0]).not.toHaveProperty('automatic')
    expect(loaded.goals?.records[0]?.works[0]?.requests[0]).not.toHaveProperty('hasActivity')
    expect(database.prepare('SELECT document_json FROM chat_turn_control').pluck().get()).toBe(raw)
    const next = store.write({
      ...legacy,
      goals: {
        currentId: 'g',
        records: legacy.goals.records.map(goal => ({
          ...goal,
          works: goal.works.map(work => ({
            ...work,
            automatic: true,
            requests: work.requests.map(request => ({ ...request, hasActivity: false })),
          })),
        })),
      },
    }, 0)
    expect(new ChatTurnControlStore(() => database).read('s')).toEqual(next)

    const { database: db2, store: store2 } = fixture()
    const preGoalRaw = JSON.stringify({ version: 1, sessionId: 's', revision: 7, queue: [], receipts: [], pausedReason: 'user_stopped' })
    db2.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 7, preGoalRaw)
    expect(store2.read('s')).toMatchObject({ revision: 7, queueRevision: 7, queue: [], pausedReason: 'user_stopped' })
    expect(store2.read('s').goals).toBeUndefined()
    expect(db2.prepare('SELECT document_json FROM chat_turn_control').pluck().get()).toBe(preGoalRaw)
  })

  it('retains quoted annotations, handles default mode/cascade, and protects future schema versions', () => {
    const { database, store } = fixture()
    const original = store.read('s')
    const next = store.write({
      ...original,
      queue: [{
        id: 'request',
        mode: 'steer',
        status: 'editing',
        createdAt: 1,
        send: {
          sessionId: 's',
          requestId: 'request',
          backendType: 'native_agent',
          content: 'hello',
          thinkingTier: 'off',
          userTurn: {
            version: 1,
            messageId: 'user',
            displayContent: 'hello',
            quotes: [{ text: 'quoted', scope: 'selection', sourceRole: 'assistant', annotation: { id: 'note', note: 'check this' } }],
            attachments: [{ name: 'a.txt', type: 'file', content: 'YWJj', annotationIds: ['note'] }],
          },
        },
        savedDraft: { version: 1, messageId: 'draft', displayContent: 'still composing' },
      }],
    }, 0)
    expect(new ChatTurnControlStore(() => database).read('s')).toEqual(next)
    expect(() => store.write(original, 0)).toThrow('chat_turn_control_conflict')
    store.setDefaultMode('steer')
    expect(new ChatTurnControlStore(() => database).defaultMode()).toBe('steer')
    database.prepare('DELETE FROM sessions WHERE id = ?').run('s')
    expect(database.prepare('SELECT * FROM chat_turn_control').all()).toEqual([])

    const { database: db2, store: store2 } = fixture()
    const v1WithExtension = JSON.stringify({ ...store2.read('s'), futureInputMode: { preserved: true } })
    db2.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 0, v1WithExtension)
    expect((store2.read('s') as unknown as Record<string, unknown>).futureInputMode).toEqual({ preserved: true })

    const futureV2 = JSON.stringify({ ...store2.read('s'), version: 2 })
    db2.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(futureV2, 's')
    expect(() => store2.read('s')).toThrow('chat_turn_control_storage_unsupported')
    expect(() => store2.write({ version: 1, sessionId: 's', revision: 0, queue: [], receipts: [], pausedReason: null }, 0)).toThrow()
    expect(db2.prepare('SELECT document_json FROM chat_turn_control').pluck().get()).toBe(futureV2)
  })
})

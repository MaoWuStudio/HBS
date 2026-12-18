// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  closeDatabase,
  createSession,
  deleteSession,
  deleteSessions,
  getDb,
  getSessionById,
} from './app-database'
import {
  ensureContextCompactionSessionSchema,
  initializeContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import {
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  resolveHarnessSessionTranscriptOwnerInDatabase,
  stringifyHarnessTranscriptOwnerSeededMetadata,
} from './harness-session-transcript-owner'
import { HbsHarnessStorage } from './hbs-harness-storage'
import {
  abortEmptyProvisionalSession,
  finalizeDraftSessionRecord,
  listOrphanedEmptyProvisionalSessions,
} from './provisional-session-lifecycle'
import {
  issueSessionCompleteDeletionAuthority,
  revokeSessionCompleteDeletionAuthority,
} from './session-complete-deletion-authority'
import {
  clearAllSessionDerivedDataForDevReset,
  clearOrphanedSessionGroupChatsAfterDelete,
  clearSessionDerivedDataBeforeDelete,
} from './session-derived-data-lifecycle'
import {
  appendSessionHistoryMessageSnapshot,
  getSessionHistoryLineageHead,
  initializeEmptySessionHistoryLineage,
} from './session-history-lineage'
import { ensureSessionHistoryLineageSchema } from './session-history-lineage-schema'
import {
  getMainSessionRuntimeAuthorityGeneration,
  revokeMainSessionRuntimeAuthority,
} from '../session-runtime-authority-lifecycle'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'

describe('provisional session persistence lifecycle', () => {
  let database: Database.Database

  beforeEach(() => {
    database = new Database(':memory:')
    database.pragma('foreign_keys = ON')
    database.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        metadata TEXT
      );
      CREATE TABLE messages (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'user',
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL DEFAULT 1,
        history_sequence INTEGER NOT NULL DEFAULT 1,
        is_complete INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (session_id, id),
        UNIQUE (session_id, history_sequence)
      );
    `)
    ensureContextCompactionSessionSchema(database)
    ensureSessionHistoryLineageSchema(database)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    database.close()
  })

  function insertProvisionalSession(
    id = 'draft-1',
    ownerToken = 'owner-1',
    transcriptOwner: 'legacy' | 'unassigned_v1' | 'core_v1' = 'legacy',
  ): void {
    const metadata = {
      [PROVISIONAL_SESSION_METADATA_KEY]: {
        schemaVersion: 1,
        kind: 'empty_chat_draft',
        ownerToken,
        createdAt: 10,
      },
    }
    database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, metadata)
      VALUES (?, 'New chat', 10, 10, ?)
    `).run(
      id,
      transcriptOwner === 'legacy'
        ? JSON.stringify(metadata)
        : stringifyHarnessTranscriptOwnerSeededMetadata(metadata, transcriptOwner),
    )
    initializeContextCompactionSessionHistoryState(database, id)
    initializeEmptySessionHistoryLineage(database, { sessionId: id, now: 10 })
  }

  it('aborts exact empty legacy and unassigned provisional drafts while rejecting polluted unassigned state before side effects', () => {
    insertProvisionalSession()
    expect(abortEmptyProvisionalSession(database, { sessionId: 'draft-1', ownerToken: 'owner-1' }))
      .toEqual({ aborted: true, reason: 'aborted' })
    expect(database.prepare('SELECT id FROM sessions WHERE id = ?').get('draft-1')).toBeUndefined()

    insertProvisionalSession('unassigned-empty', 'owner-empty', 'unassigned_v1')
    expect(abortEmptyProvisionalSession(database, { sessionId: 'unassigned-empty', ownerToken: 'owner-empty' }))
      .toEqual({ aborted: true, reason: 'aborted' })

    insertProvisionalSession('unassigned-polluted', 'owner-polluted', 'unassigned_v1')
    database.prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('unassigned-polluted')
    const generation = getMainSessionRuntimeAuthorityGeneration('unassigned-polluted')
    const beforeDeleteTransaction = vi.fn()

    expect(() => abortEmptyProvisionalSession(database, {
      sessionId: 'unassigned-polluted',
      ownerToken: 'owner-polluted',
    }, { beforeDeleteTransaction })).toThrow('harness_session_unassigned_transcript_not_empty')
    expect(getMainSessionRuntimeAuthorityGeneration('unassigned-polluted')).toBe(generation)
    expect(beforeDeleteTransaction).not.toHaveBeenCalled()
    expect(database.prepare('SELECT id FROM sessions WHERE id = ?').get('unassigned-polluted'))
      .toEqual({ id: 'unassigned-polluted' })
  })

  it('retains a provisional draft on token mismatch, messages, canonical rollout, provider resume, or pre-delete adoption', () => {
    insertProvisionalSession()
    expect(abortEmptyProvisionalSession(database, { sessionId: 'draft-1', ownerToken: 'stale-owner' }))
      .toEqual({ aborted: false, reason: 'token_mismatch' })

    database.prepare('INSERT INTO messages (id, session_id, content) VALUES (?, ?, ?)')
      .run('message-1', 'draft-1', 'adopted')
    expect(abortEmptyProvisionalSession(database, { sessionId: 'draft-1', ownerToken: 'owner-1' }))
      .toEqual({ aborted: false, reason: 'adopted' })

    insertProvisionalSession('rollout-only', 'owner-r')
    appendSessionHistoryMessageSnapshot(database, {
      sessionId: 'rollout-only',
      message: { id: 'canonical-message', sessionId: 'rollout-only', role: 'user', content: 'canonical history', timestamp: 11, historySequence: 1, isComplete: true },
    })
    expect(database.prepare("SELECT COUNT(*) AS count FROM messages WHERE session_id = 'rollout-only'").get()).toEqual({ count: 0 })
    expect(abortEmptyProvisionalSession(database, { sessionId: 'rollout-only', ownerToken: 'owner-r' }))
      .toEqual({ aborted: false, reason: 'adopted' })

    insertProvisionalSession('race-rollout', 'owner-race')
    expect(abortEmptyProvisionalSession(database, { sessionId: 'race-rollout', ownerToken: 'owner-race' }, {
      beforeDeleteTransaction: () => {
        appendSessionHistoryMessageSnapshot(database, {
          sessionId: 'race-rollout',
          message: { id: 'adopted-during-pre-delete', sessionId: 'race-rollout', role: 'user', content: 'adopted', timestamp: 11, historySequence: 1, isComplete: true },
        })
      },
    })).toEqual({ aborted: false, reason: 'adopted' })

    insertProvisionalSession('race-selection', 'owner-sel')
    expect(abortEmptyProvisionalSession(database, { sessionId: 'race-selection', ownerToken: 'owner-sel' }, {
      beforeDeleteTransaction: () => {
        const metadata = JSON.parse(database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get('race-selection') as string) as Record<string, unknown>
        metadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY] = { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' }
        database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), 'race-selection')
      },
    })).toEqual({ aborted: false, reason: 'adopted' })

    insertProvisionalSession('provider-resume', 'owner-p')
    const providerMeta = JSON.parse(database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get('provider-resume') as string) as Record<string, unknown>
    providerMeta.providerRuntimeStateV1 = { provider: 'claude', resumeToken: 'resume-1' }
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify(providerMeta), 'provider-resume')
    expect(abortEmptyProvisionalSession(database, { sessionId: 'provider-resume', ownerToken: 'owner-p' }))
      .toEqual({ aborted: false, reason: 'adopted' })
  })

  it('finalizes title and metadata atomically, preserves reserved owners, and rejects missing/polluted/adopted drafts', () => {
    insertProvisionalSession()
    finalizeDraftSessionRecord(database, {
      sessionId: 'draft-1',
      provisionalOwnerToken: 'owner-1',
      title: 'Final title',
      updatedAt: 20,
      taskDescription: 'Final task',
    })
    expect(database.prepare('SELECT title, updated_at AS updatedAt, metadata FROM sessions WHERE id = ?').get('draft-1')).toEqual({
      title: 'Final title',
      updatedAt: 20,
      metadata: JSON.stringify({ taskDescription: 'Final task' }),
    })
    expect(() => finalizeDraftSessionRecord(database, {
      sessionId: 'missing',
      provisionalOwnerToken: 'owner-1',
      title: 'Must not recreate',
      updatedAt: 20,
      taskDescription: '',
    })).toThrow('draft_session_missing')

    for (const owner of ['core_v1', 'unassigned_v1'] as const) {
      const id = `draft-${owner}`
      insertProvisionalSession(id, 'owner-1', owner)
      finalizeDraftSessionRecord(database, {
        sessionId: id,
        provisionalOwnerToken: 'owner-1',
        title: 'Final owned title',
        updatedAt: 20,
        taskDescription: 'Final task',
      })
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, id)).toBe(owner)
      const raw = database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get(id) as string
      expect(JSON.parse(raw)).toMatchObject({
        taskDescription: 'Final task',
        [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner },
      })
    }

    insertProvisionalSession('draft-unassigned', 'owner-unassigned', 'unassigned_v1')
    database.prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('draft-unassigned')
    const before = database.prepare('SELECT title, updated_at AS updatedAt, metadata FROM sessions WHERE id = ?').get('draft-unassigned')
    expect(() => finalizeDraftSessionRecord(database, {
      sessionId: 'draft-unassigned',
      provisionalOwnerToken: 'owner-unassigned',
      title: 'Must not persist',
      updatedAt: 30,
      taskDescription: 'Must not persist',
    })).toThrow('harness_session_unassigned_transcript_not_empty')
    expect(database.prepare('SELECT title, updated_at AS updatedAt, metadata FROM sessions WHERE id = ?').get('draft-unassigned')).toEqual(before)

    insertProvisionalSession('selection-draft', 'selection-owner')
    const selectionMeta = JSON.parse(database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get('selection-draft') as string) as Record<string, unknown>
    selectionMeta[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY] = { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' }
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify(selectionMeta), 'selection-draft')
    expect(() => finalizeDraftSessionRecord(database, {
      sessionId: 'selection-draft',
      provisionalOwnerToken: 'selection-owner',
      title: 'Must not finalize',
      updatedAt: 30,
      taskDescription: 'Must not persist',
    })).toThrow('selection_ai_persisted_run_renderer_mutation_forbidden')

    insertProvisionalSession('provider-draft', 'provider-owner')
    const providerMeta = JSON.parse(database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get('provider-draft') as string) as Record<string, unknown>
    providerMeta.providerRuntimeStateV1 = { provider: 'claude', resumeToken: 'adopted' }
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify(providerMeta), 'provider-draft')
    expect(() => finalizeDraftSessionRecord(database, {
      sessionId: 'provider-draft',
      provisionalOwnerToken: 'provider-owner',
      title: 'Must not finalize',
      updatedAt: 30,
      taskDescription: 'Must not persist',
    })).toThrow('finalize_session_draft_adopted')
  })

  it('lists only untouched 0-message provisional drafts for startup sweep while keeping renamed or populated rows', () => {
    insertProvisionalSession('orphan-1', 'owner-orphan-1')
    database.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('新对话', 'orphan-1')
    insertProvisionalSession('renamed-draft', 'owner-renamed')
    database.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('用户手动命名', 'renamed-draft')
    insertProvisionalSession('populated-draft', 'owner-populated')
    database.prepare('UPDATE sessions SET title = ?, message_count = 1 WHERE id = ?').run('新对话', 'populated-draft')
    database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata)
      VALUES ('non-provisional-empty', '新对话', 10, 10, 0, NULL)
    `).run()

    expect(listOrphanedEmptyProvisionalSessions(database)).toEqual([
      { sessionId: 'orphan-1', ownerToken: 'owner-orphan-1' },
    ])
  })
})

describe('application database deletion transcript-owner and cleanup boundaries', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-owner-delete-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function createCoreSession(sessionId: string): void {
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  }

  function createUnassignedSession(sessionId: string): void {
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
  }

  function runningSnapshot(sessionId: string): HarnessSessionSnapshot {
    return {
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 10,
      updatedAt: 10,
      modelId: 'model-1',
      messages: [{ id: 'user-1', role: 'user', content: [{ type: 'text', text: 'Keep this running session.' }], createdAt: 10 }],
      turns: [{ id: 'turn-1', status: 'running', startedAt: 10, inputMessageId: 'user-1', outputMessageIds: [], runtimeId: 'runtime-1', modelId: 'model-1' }],
      contextCheckpoints: [],
    }
  }

  function initializedSnapshot(sessionId: string): HarnessSessionSnapshot {
    return { schemaVersion: 1, id: sessionId, revision: 0, createdAt: 10, updatedAt: 10, messages: [], turns: [], contextCheckpoints: [] }
  }

  it('blocks unauthorized single and batch deletion of core_v1 sessions and accepts exact one-time issued authority', async () => {
    createCoreSession('core-running')
    createCoreSession('core-settled')
    createCoreSession('core-peer')
    createSession({ id: 'legacy-batch', title: 'Legacy batch', createdAt: 1, updatedAt: 1 })
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await harnessStorage.save(runningSnapshot('core-running'), null)
    await harnessStorage.save(initializedSnapshot('core-settled'), null)
    await harnessStorage.save(initializedSnapshot('core-peer'), null)
    const beforeDeleteTransaction = vi.fn()

    expect(() => deleteSession('core-running', { beforeDeleteTransaction }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(() => deleteSession('core-settled', { beforeDeleteTransaction }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(() => deleteSession('core-settled', {
      beforeDeleteTransaction,
      completeDeletionAuthority: Object.freeze({ sessionId: 'core-settled' }),
    })).toThrow('session_complete_deletion_authority_invalid')
    expect(() => deleteSessions(['legacy-batch', 'core-running'], { beforeDeleteTransaction }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')

    expect(beforeDeleteTransaction).not.toHaveBeenCalled()
    expect(getSessionById('legacy-batch')).not.toBeNull()
    expect((await harnessStorage.load('core-running'))?.turns[0]?.status).toBe('running')

    const admission = tryAcquireMainSessionOperation({ sessionId: 'core-settled', owner: 'history_mutation' })
    expect(admission.ok).toBe(true)
    if (!admission.ok) return
    const revocation = revokeMainSessionRuntimeAuthority('core-settled', 'session_deleted')
    const authority = issueSessionCompleteDeletionAuthority(getDb(), {
      sessionIds: ['core-settled'],
      runtimeAuthorityRevocations: [revocation],
    })
    try {
      expect(() => deleteSession('core-peer', { completeDeletionAuthority: authority }))
        .toThrow('session_complete_deletion_authority_invalid')
      expect(() => deleteSession('core-settled', { completeDeletionAuthority: authority })).not.toThrow()
      expect(() => deleteSession('core-settled', { completeDeletionAuthority: authority }))
        .toThrow('session_complete_deletion_authority_invalid')
      expect(getSessionById('core-settled')).toBeNull()
      expect(getSessionById('core-peer')).not.toBeNull()
    } finally {
      revokeSessionCompleteDeletionAuthority(authority)
      admission.lease.release()
    }
  })

  it('handles unassigned deletion, core provisional abort rejection, and synchronous external cleanup ordering', async () => {
    createUnassignedSession('unassigned-empty')
    const onEmpty = vi.fn()
    expect(() => deleteSession('unassigned-empty', { beforeDeleteTransaction: onEmpty })).not.toThrow()
    expect(onEmpty).toHaveBeenCalledOnce()
    expect(getSessionById('unassigned-empty')).toBeNull()

    createSession({ id: 'legacy-peer', title: 'Legacy peer', createdAt: 1, updatedAt: 1 })
    createUnassignedSession('unassigned-polluted')
    getDb().prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('unassigned-polluted')
    const onPolluted = vi.fn()
    expect(() => deleteSessions(['legacy-peer', 'unassigned-polluted'], { beforeDeleteTransaction: onPolluted }))
      .toThrow('harness_session_unassigned_transcript_not_empty')
    expect(onPolluted).not.toHaveBeenCalled()
    expect(getSessionById('legacy-peer')).not.toBeNull()

    createSession({
      id: 'core-provisional',
      title: 'Core provisional',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        [PROVISIONAL_SESSION_METADATA_KEY]: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'owner-1', createdAt: 1 },
      },
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await harnessStorage.save(initializedSnapshot('core-provisional'), null)
    const onProvisional = vi.fn()
    expect(() => abortEmptyProvisionalSession(getDb(), { sessionId: 'core-provisional', ownerToken: 'owner-1' }, { beforeDeleteTransaction: onProvisional }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(onProvisional).not.toHaveBeenCalled()

    createSession({ id: 'cleanup-ok', title: 'Cleanup ok', createdAt: 1, updatedAt: 1 })
    const generation = getMainSessionRuntimeAuthorityGeneration('cleanup-ok')
    let callbackCount = 0
    deleteSession('cleanup-ok', {
      beforeDeleteTransaction: ({ database, sessionIds }) => {
        callbackCount += 1
        expect(sessionIds).toEqual(['cleanup-ok'])
        expect(database.inTransaction).toBe(false)
        expect(getMainSessionRuntimeAuthorityGeneration('cleanup-ok')).toBe(generation + 1)
        expect(database.prepare('SELECT id FROM sessions WHERE id = ?').get('cleanup-ok')).toEqual({ id: 'cleanup-ok' })
      },
    })
    expect(callbackCount).toBe(1)
    expect(getSessionById('cleanup-ok')).toBeNull()

    createSession({ id: 'cleanup-fail', title: 'Cleanup fail', createdAt: 1, updatedAt: 1 })
    expect(() => deleteSession('cleanup-fail', {
      beforeDeleteTransaction: () => { throw new Error('external cleanup failed') },
    })).toThrow('external cleanup failed')
    expect(getSessionById('cleanup-fail')).not.toBeNull()
    expect(getSessionHistoryLineageHead(getDb(), 'cleanup-fail')).toMatchObject({ sessionId: 'cleanup-fail' })
  })

  it('allows single and batch session deletion even when rollout lineage or image blobs are corrupted', async () => {
    createSession({ id: 'corrupt-lineage-1', title: 'Corrupt 1', createdAt: 1, updatedAt: 1 })
    createSession({ id: 'corrupt-lineage-2', title: 'Corrupt 2', createdAt: 2, updatedAt: 2 })
    createCoreSession('corrupt-core-image')
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await harnessStorage.save({
      schemaVersion: 1,
      id: 'corrupt-core-image',
      revision: 0,
      createdAt: 10,
      updatedAt: 10,
      messages: [{
        id: 'img-user',
        role: 'user',
        createdAt: 10,
        content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
      }],
      turns: [],
      contextCheckpoints: [],
    }, null)

    const db = getDb()
    db.prepare('DELETE FROM session_history_heads WHERE session_id = ?').run('corrupt-lineage-1')
    db.prepare('DELETE FROM session_history_heads WHERE session_id = ?').run('corrupt-lineage-2')
    db.prepare('UPDATE session_image_blobs SET bytes = ?').run(Buffer.from('corrupted-bytes'))

    expect(() => deleteSession('corrupt-lineage-1')).not.toThrow()
    expect(getSessionById('corrupt-lineage-1')).toBeNull()
    expect(deleteSessions(['corrupt-lineage-2'])).toBe(1)
    expect(getSessionById('corrupt-lineage-2')).toBeNull()

    const admission = tryAcquireMainSessionOperation({ sessionId: 'corrupt-core-image', owner: 'history_mutation' })
    expect(admission.ok).toBe(true)
    if (!admission.ok) return
    const revocation = revokeMainSessionRuntimeAuthority('corrupt-core-image', 'session_deleted')
    const authority = issueSessionCompleteDeletionAuthority(db, {
      sessionIds: ['corrupt-core-image'],
      runtimeAuthorityRevocations: [revocation],
    })
    try {
      expect(() => deleteSession('corrupt-core-image', { completeDeletionAuthority: authority })).not.toThrow()
      expect(getSessionById('corrupt-core-image')).toBeNull()
      expect(db.prepare('SELECT COUNT(*) FROM session_image_blobs').pluck().get()).toBe(0)
    } finally {
      revokeSessionCompleteDeletionAuthority(authority)
      admission.lease.release()
    }
  })
})

describe('session derived data lifecycle', () => {
  let database: Database.Database

  function rowIds(tableName: string, idColumn: string): string[] {
    return (database.prepare(`SELECT ${idColumn} AS id FROM ${tableName} ORDER BY ${idColumn}`).all() as Array<{ id: string }>)
      .map((row) => row.id)
  }

  function triggerSql(name: string): string | null {
    const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(name) as { sql: string | null } | undefined
    return row?.sql ?? null
  }

  function createSchemaAndSeed(): void {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE openai_compatible_completed_host_actions (action_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE openai_compatible_host_action_reservations_v1 (reservation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE approval_decision_log (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE approval_policy_rules (id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_ref TEXT);
      CREATE TABLE source_patch_observation_bridge_records (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE agent_scratch_notes (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE resource_usages (usage_id TEXT PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL);
      CREATE TABLE runtime_command_aggregates (command_id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE runtime_command_journal (event_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id));
      CREATE TABLE runtime_command_outbox (outbox_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id));
      CREATE TABLE runtime_command_execution_control (command_id TEXT PRIMARY KEY, FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id));
      CREATE TABLE runtime_command_execution_control_journal (event_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id));
      CREATE TRIGGER runtime_command_journal_no_delete BEFORE DELETE ON runtime_command_journal BEGIN SELECT RAISE(ABORT, 'runtime_command_journal_append_only'); END;
      CREATE TRIGGER runtime_command_execution_control_journal_no_delete BEFORE DELETE ON runtime_command_execution_control_journal BEGIN SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only'); END;
      CREATE TABLE runtime_events (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE runtime_event_refs (ref_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, FOREIGN KEY (event_id) REFERENCES runtime_events(id) ON DELETE CASCADE);
      CREATE TABLE runtime_event_write_denials (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE runtime_context_audit_execution_history (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE runtime_durable_executions (invocation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE runtime_durable_execution_observer_outbox (outbox_id TEXT PRIMARY KEY, invocation_id TEXT NOT NULL, FOREIGN KEY (invocation_id) REFERENCES runtime_durable_executions(invocation_id));
      CREATE TABLE agent_group_chats (id TEXT PRIMARY KEY, created_by_session_id TEXT);
      CREATE TABLE agent_group_chat_participants (chat_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (chat_id, session_id), FOREIGN KEY (chat_id) REFERENCES agent_group_chats(id) ON DELETE CASCADE, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE agent_group_chat_messages (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, session_id TEXT NOT NULL, FOREIGN KEY (chat_id) REFERENCES agent_group_chats(id) ON DELETE CASCADE, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);

      INSERT INTO sessions VALUES ('target-session'), ('other-session');
      INSERT INTO app_settings VALUES ('theme', 'dark');
      INSERT INTO openai_compatible_completed_host_actions VALUES ('target-action', 'target-session'), ('other-action', 'other-session');
      INSERT INTO openai_compatible_host_action_reservations_v1 VALUES ('target-reservation', 'target-session'), ('other-reservation', 'other-session');
      INSERT INTO approval_decision_log VALUES ('target-decision', 'target-session'), ('other-decision', 'other-session');
      INSERT INTO approval_policy_rules VALUES ('target-rule', 'session', 'target-session'), ('other-rule', 'session', 'other-session'), ('global-rule', 'global', 'target-session');
      INSERT INTO source_patch_observation_bridge_records VALUES ('target-patch', 'target-session'), ('other-patch', 'other-session');
      INSERT INTO agent_scratch_notes VALUES ('target-note', 'target-session'), ('other-note', 'other-session'), ('global-note', NULL);
      INSERT INTO resource_usages VALUES ('target-session-usage', 'session', 'target-session'), ('other-session-usage', 'session', 'other-session'), ('global-usage', 'note', 'global-note');
      INSERT INTO runtime_command_aggregates VALUES ('target-command', 'target-session'), ('other-command', 'other-session'), ('global-command', NULL);
      INSERT INTO runtime_command_journal VALUES ('target-command-event', 'target-command'), ('other-command-event', 'other-command'), ('global-command-event', 'global-command');
      INSERT INTO runtime_command_outbox VALUES ('target-outbox', 'target-command'), ('other-outbox', 'other-command'), ('global-outbox', 'global-command');
      INSERT INTO runtime_command_execution_control VALUES ('target-command'), ('other-command'), ('global-command');
      INSERT INTO runtime_command_execution_control_journal VALUES ('target-control-event', 'target-command'), ('other-control-event', 'other-command'), ('global-control-event', 'global-command');
      INSERT INTO runtime_events VALUES ('target-event', 'target-session'), ('other-event', 'other-session'), ('global-event', NULL);
      INSERT INTO runtime_event_refs VALUES ('target-ref', 'target-event'), ('other-ref', 'other-event'), ('global-ref', 'global-event');
      INSERT INTO runtime_event_write_denials VALUES ('target-denial', 'target-session'), ('other-denial', 'other-session'), ('global-denial', NULL);
      INSERT INTO runtime_context_audit_execution_history VALUES ('target-audit', 'target-session'), ('other-audit', 'other-session'), ('global-audit', NULL);
      INSERT INTO runtime_durable_executions VALUES ('target-invocation', 'target-session'), ('other-invocation', 'other-session');
      INSERT INTO runtime_durable_execution_observer_outbox VALUES ('target-observer-1', 'target-invocation'), ('target-observer-2', 'target-invocation'), ('other-observer', 'other-invocation');
      INSERT INTO agent_group_chats VALUES ('target-only-chat', 'target-session'), ('shared-chat', 'target-session'), ('other-owned-target-participant-chat', 'other-session'), ('global-empty-chat', NULL), ('other-chat', 'other-session');
      INSERT INTO agent_group_chat_participants VALUES ('target-only-chat', 'target-session'), ('shared-chat', 'target-session'), ('shared-chat', 'other-session'), ('other-owned-target-participant-chat', 'target-session'), ('other-chat', 'other-session');
      INSERT INTO agent_group_chat_messages VALUES ('target-chat-message', 'target-only-chat', 'target-session'), ('shared-chat-message', 'shared-chat', 'other-session'), ('other-chat-message', 'other-chat', 'other-session');
    `)
  }

  beforeEach(() => {
    database = new Database(':memory:')
    createSchemaAndSeed()
  })

  afterEach(() => {
    database.close()
  })

  it('removes only target-session derived data, cleans orphaned group chats, and restores append-only triggers exactly', () => {
    const journalTriggerBefore = triggerSql('runtime_command_journal_no_delete')
    const controlTriggerBefore = triggerSql('runtime_command_execution_control_journal_no_delete')

    const result = database.transaction(() => {
      const preparation = clearSessionDerivedDataBeforeDelete(database, ['target-session'])
      database.prepare('DELETE FROM sessions WHERE id = ?').run('target-session')
      const groupChatCleanup = clearOrphanedSessionGroupChatsAfterDelete(database, preparation)
      return { preparation, groupChatCleanup }
    })()

    expect(result.groupChatCleanup).toEqual({ deletedGroupChatCount: 1, clearedCreatorReferenceCount: 1 })
    expect([...result.preparation.candidateGroupChatIds].sort()).toEqual([
      'other-owned-target-participant-chat',
      'shared-chat',
      'target-only-chat',
    ])
    expect(result.preparation.deletedRowsByTable).toMatchObject({
      runtime_durable_execution_observer_outbox: 2,
      runtime_durable_executions: 1,
    })

    const expectedRows: ReadonlyArray<[string, string, string[]]> = [
      ['sessions', 'id', ['other-session']],
      ['openai_compatible_completed_host_actions', 'action_id', ['other-action']],
      ['openai_compatible_host_action_reservations_v1', 'reservation_id', ['other-reservation']],
      ['approval_decision_log', 'id', ['other-decision']],
      ['approval_policy_rules', 'id', ['global-rule', 'other-rule']],
      ['source_patch_observation_bridge_records', 'id', ['other-patch']],
      ['agent_scratch_notes', 'id', ['global-note', 'other-note']],
      ['resource_usages', 'usage_id', ['global-usage', 'other-session-usage']],
      ['runtime_command_aggregates', 'command_id', ['global-command', 'other-command']],
      ['runtime_command_journal', 'event_id', ['global-command-event', 'other-command-event']],
      ['runtime_command_outbox', 'outbox_id', ['global-outbox', 'other-outbox']],
      ['runtime_command_execution_control', 'command_id', ['global-command', 'other-command']],
      ['runtime_command_execution_control_journal', 'event_id', ['global-control-event', 'other-control-event']],
      ['runtime_events', 'id', ['global-event', 'other-event']],
      ['runtime_event_refs', 'ref_id', ['global-ref', 'other-ref']],
      ['runtime_event_write_denials', 'id', ['global-denial', 'other-denial']],
      ['runtime_context_audit_execution_history', 'id', ['global-audit', 'other-audit']],
      ['runtime_durable_executions', 'invocation_id', ['other-invocation']],
      ['runtime_durable_execution_observer_outbox', 'outbox_id', ['other-observer']],
      ['agent_group_chats', 'id', ['global-empty-chat', 'other-chat', 'other-owned-target-participant-chat', 'shared-chat']],
    ]
    for (const [table, column, expected] of expectedRows) {
      expect(rowIds(table, column), table).toEqual(expected)
    }

    expect(database.prepare("SELECT created_by_session_id FROM agent_group_chats WHERE id = 'shared-chat'").get())
      .toEqual({ created_by_session_id: null })
    expect(database.prepare("SELECT created_by_session_id FROM agent_group_chats WHERE id = 'other-owned-target-participant-chat'").get())
      .toEqual({ created_by_session_id: 'other-session' })
    expect(database.prepare('SELECT value FROM app_settings WHERE key = ?').get('theme')).toEqual({ value: 'dark' })
    expect(triggerSql('runtime_command_journal_no_delete')).toBe(journalTriggerBefore)
    expect(triggerSql('runtime_command_execution_control_journal_no_delete')).toBe(controlTriggerBefore)
  })

  it('requires outer transaction and rolls back both command and durable-execution cleanup atomically', () => {
    expect(() => clearSessionDerivedDataBeforeDelete(database, ['target-session']))
      .toThrow('must run inside the session delete transaction')

    const journalTriggerBefore = triggerSql('runtime_command_journal_no_delete')
    const controlTriggerBefore = triggerSql('runtime_command_execution_control_journal_no_delete')
    database.exec(`
      CREATE TRIGGER fail_target_command_delete BEFORE DELETE ON runtime_command_aggregates
      WHEN OLD.command_id = 'target-command' BEGIN SELECT RAISE(ABORT, 'injected command cleanup failure'); END;
    `)
    expect(() => database.transaction(() => {
      clearSessionDerivedDataBeforeDelete(database, ['target-session'])
    })()).toThrow('injected command cleanup failure')
    expect(rowIds('runtime_command_aggregates', 'command_id')).toEqual(['global-command', 'other-command', 'target-command'])
    expect(rowIds('runtime_command_journal', 'event_id')).toContain('target-command-event')
    expect(rowIds('runtime_command_execution_control_journal', 'event_id')).toContain('target-control-event')
    expect(triggerSql('runtime_command_journal_no_delete')).toBe(journalTriggerBefore)
    expect(triggerSql('runtime_command_execution_control_journal_no_delete')).toBe(controlTriggerBefore)

    database.exec(`
      DROP TRIGGER fail_target_command_delete;
      CREATE TRIGGER fail_target_runtime_event_delete BEFORE DELETE ON runtime_events
      WHEN OLD.id = 'target-event' BEGIN SELECT RAISE(ABORT, 'injected runtime event cleanup failure'); END;
    `)
    expect(() => database.transaction(() => {
      clearSessionDerivedDataBeforeDelete(database, ['target-session'])
    })()).toThrow('injected runtime event cleanup failure')
    expect(rowIds('runtime_durable_executions', 'invocation_id')).toEqual(['other-invocation', 'target-invocation'])
    expect(rowIds('runtime_durable_execution_observer_outbox', 'outbox_id')).toEqual(['other-observer', 'target-observer-1', 'target-observer-2'])
  })

  it('clears durable executions and orphan runtime children on dev reset while preserving app_settings and triggers', () => {
    const result = database.transaction(() => clearAllSessionDerivedDataForDevReset(database))()
    expect(rowIds('runtime_durable_execution_observer_outbox', 'outbox_id')).toEqual([])
    expect(rowIds('runtime_durable_executions', 'invocation_id')).toEqual([])
    expect(result).toMatchObject({ runtime_durable_execution_observer_outbox: 3, runtime_durable_executions: 2 })
    expect(rowIds('sessions', 'id')).toEqual(['other-session', 'target-session'])

    database.close()
    database = new Database(':memory:')
    database.exec(`
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO app_settings VALUES ('theme', 'dark');
      CREATE TABLE runtime_command_journal (event_id TEXT PRIMARY KEY, command_id TEXT NOT NULL);
      CREATE TABLE runtime_command_execution_control_journal (event_id TEXT PRIMARY KEY, command_id TEXT NOT NULL);
      CREATE TABLE runtime_command_outbox (outbox_id TEXT PRIMARY KEY, command_id TEXT NOT NULL);
      CREATE TABLE runtime_command_execution_control (command_id TEXT PRIMARY KEY);
      CREATE TRIGGER runtime_command_journal_no_delete BEFORE DELETE ON runtime_command_journal BEGIN SELECT RAISE(ABORT, 'runtime_command_journal_append_only'); END;
      CREATE TRIGGER runtime_command_execution_control_journal_no_delete BEFORE DELETE ON runtime_command_execution_control_journal BEGIN SELECT RAISE(ABORT, 'runtime_command_execution_control_journal_append_only'); END;
      INSERT INTO runtime_command_journal VALUES ('orphan-journal', 'missing-command');
      INSERT INTO runtime_command_execution_control_journal VALUES ('orphan-control-journal', 'missing-command');
      INSERT INTO runtime_command_outbox VALUES ('orphan-outbox', 'missing-command');
      INSERT INTO runtime_command_execution_control VALUES ('missing-command');
      CREATE TABLE runtime_event_refs (ref_id TEXT PRIMARY KEY, event_id TEXT NOT NULL);
      INSERT INTO runtime_event_refs VALUES ('orphan-ref', 'missing-event');
    `)
    const journalTriggerBefore = triggerSql('runtime_command_journal_no_delete')
    const controlTriggerBefore = triggerSql('runtime_command_execution_control_journal_no_delete')

    database.transaction(() => clearAllSessionDerivedDataForDevReset(database))()

    for (const [tableName, idColumn] of [
      ['runtime_command_journal', 'event_id'],
      ['runtime_command_execution_control_journal', 'event_id'],
      ['runtime_command_outbox', 'outbox_id'],
      ['runtime_command_execution_control', 'command_id'],
      ['runtime_event_refs', 'ref_id'],
    ] as const) {
      expect(rowIds(tableName, idColumn), tableName).toEqual([])
    }
    expect(database.prepare('SELECT value FROM app_settings WHERE key = ?').get('theme')).toEqual({ value: 'dark' })
    expect(triggerSql('runtime_command_journal_no_delete')).toBe(journalTriggerBefore)
    expect(triggerSql('runtime_command_execution_control_journal_no_delete')).toBe(controlTriggerBefore)
  })
})

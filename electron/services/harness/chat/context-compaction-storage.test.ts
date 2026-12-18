// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ContextCompactionCommandResult } from '@shared/chat/contextCompactionCommand'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'

const commandMocks = vi.hoisted(() => ({
  database: { kind: 'app-database' },
  getDb: vi.fn(),
  getSessionById: vi.fn(),
  resolveHarnessSessionTranscriptOwnerInDatabase: vi.fn(),
  compactHbsHarnessCoreSession: vi.fn(),
}))

vi.mock('../../persistence/database/app-database', () => ({
  getDb: commandMocks.getDb,
  getSessionById: commandMocks.getSessionById,
}))

vi.mock('../../persistence/database/harness-session-transcript-owner', () => ({
  resolveHarnessSessionTranscriptOwnerInDatabase:
    commandMocks.resolveHarnessSessionTranscriptOwnerInDatabase,
}))

vi.mock('./hbs-harness-core-manual-compaction', () => ({
  compactHbsHarnessCoreSession: commandMocks.compactHbsHarnessCoreSession,
}))

import type { ContextCompactionSegment } from './context-compaction'
import { contextCompactionCommandService } from './context-compaction-command-service'
import {
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  ContextCompactionCheckpointConflictError,
  ContextCompactionSessionStore,
  InMemoryContextCompactionSessionStorageAdapter,
  SqliteContextCompactionSessionStorageAdapter,
  type ContextCompactionSessionStorageAdapter,
  type ContextCompactionSessionStoredRow,
} from './context-compaction-session-store'
import {
  appendContextCompactionSegment,
  configureContextCompactionPersistenceHostForTest,
  getContextCompactionLedgerPath,
  getContextCompactionRoot,
  loadContextCompactionLedger,
} from './context-compaction-store'
import {
  installWorkspaceSidecarAuthorityHost,
  type WorkspaceSidecarAuthorityHost,
} from '../../workspace/sidecars/workspace-sidecar-authority-port'
import {
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  ensureContextCompactionSessionSchema,
  initializeContextCompactionSessionHistoryState,
} from '../../persistence/database/context-compaction-schema'
import {
  appendSessionHistoryMessageSnapshot,
  initializeEmptySessionHistoryLineage,
} from '../../persistence/database/session-history-lineage'
import {
  ensureSessionHistoryLineageSchema,
  SESSION_HISTORY_HEADS_TABLE,
} from '../../persistence/database/session-history-lineage-schema'

function createSegment(input: {
  id: string
  sessionId?: string
  parentSegmentId?: string
  summary?: string
  quality?: 'schema_validated' | 'verified'
  sourceHistoryRevision?: number
  prefixEndSequence?: number
  prefixEndMessageId?: string
}): ContextCompactionSegment {
  const sessionId = input.sessionId ?? 'session-1'
  return {
    version: 1,
    id: input.id,
    sessionId,
    channel: 'active_compaction',
    trigger: 'manual_user',
    scope: 'session',
    createdAt: new Date(1_800_000_000_000 + Number(input.id.match(/\d+/)?.[0] ?? 0)).toISOString(),
    createdBy: 'system',
    sourceRefs: [{ kind: 'session', id: sessionId }],
    summary: input.summary ?? `Durable summary for ${input.id}`,
    replacementCheckpoint: {
      kind: 'history-replacement',
      sourceHistoryRevision: input.sourceHistoryRevision ?? 0,
      prefixEndSequence: input.prefixEndSequence ?? 1,
      prefixEndMessageId: input.prefixEndMessageId ?? 'message-1',
      rawHistoryPrefixMessageCount: 1,
      retainedTailMessageCount: 0,
      projectionKey: 'projection-bound',
      ...(input.parentSegmentId ? { parentSegmentId: input.parentSegmentId } : {}),
    },
    quality: {
      status: input.quality ?? 'schema_validated',
      checkedBy: 'system',
      notes: 'model_generated_unverified',
    },
  }
}

function createCheckpointSegment(input: {
  id: string
  sourceHistoryRevision?: number
  prefixEndSequence?: number
  prefixEndMessageId?: string
  parentSegmentId?: string
  droppedPrefixMessageCount?: number
}): ContextCompactionSegment {
  const droppedPrefixMessageCount = input.droppedPrefixMessageCount
  return {
    ...createSegment({ id: input.id }),
    ...(droppedPrefixMessageCount !== undefined
      ? {
          summaryCoverage: {
            sourceMessageCount: droppedPrefixMessageCount + 1,
            summarizedStartIndex: droppedPrefixMessageCount,
            summarizedEndIndexExclusive: droppedPrefixMessageCount + 1,
            summarizedMessageCount: 1,
            droppedPrefixMessageCount,
          },
        }
      : {}),
    replacementCheckpoint: {
      kind: 'history-replacement',
      sourceHistoryRevision: input.sourceHistoryRevision ?? 0,
      prefixEndSequence: input.prefixEndSequence ?? 1,
      prefixEndMessageId: input.prefixEndMessageId ?? 'message-1',
      rawHistoryPrefixMessageCount: Math.max(1, (droppedPrefixMessageCount ?? 0) + 1),
      retainedTailMessageCount: 0,
      projectionKey: 'projection-bound',
      ...(droppedPrefixMessageCount
        ? {
            retainedMessageRefs: [{ messageId: 'message-1', historySequence: 1 }],
            unsummarizedPrefixRefs: [{ messageId: 'message-1', historySequence: 1 }],
          }
        : {}),
      ...(input.parentSegmentId ? { parentSegmentId: input.parentSegmentId } : {}),
    },
  }
}

function createDatabase(): Database.Database {
  const database = new Database(':memory:')
  database.pragma('foreign_keys = ON')
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY);
    CREATE TABLE messages (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      history_sequence INTEGER NOT NULL,
      is_complete INTEGER NOT NULL,
      PRIMARY KEY (session_id, id),
      UNIQUE (session_id, history_sequence),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
  `)
  return database
}

function prepareSession(database: Database.Database, sessionId = 'session-1'): void {
  ensureContextCompactionSessionSchema(database)
  ensureSessionHistoryLineageSchema(database)
  database.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId)
  initializeContextCompactionSessionHistoryState(database, sessionId)
  initializeEmptySessionHistoryLineage(database, { sessionId, now: 1 })
  database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, timestamp, history_sequence, is_complete
    ) VALUES (?, ?, 'user', 'message one', ?, ?, 1)
  `).run('message-1', sessionId, 1, 1)
  appendSessionHistoryMessageSnapshot(database, {
    sessionId,
    message: {
      id: 'message-1',
      sessionId,
      role: 'user',
      content: 'message one',
      timestamp: 1,
      historySequence: 1,
      isComplete: true,
    },
  })
}

function createHistoryDatabase(): Database.Database {
  const database = createDatabase()
  prepareSession(database)
  return database
}

function rowCount(database: Database.Database, sessionId = 'session-1'): number {
  const row = database.prepare(`
    SELECT COUNT(*) AS count
    FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
  `).get(sessionId) as { count: number }
  return row.count
}

describe('session-owned context compaction checkpoint store', () => {
  const databases: Database.Database[] = []

  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  it('loads multiple checkpoints and their parent chain through a new store instance', () => {
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const parent = createSegment({ id: 'segment-1' })
    const child = createSegment({ id: 'segment-2', parentSegmentId: parent.id })
    new ContextCompactionSessionStore(adapter).commit(parent, 1)
    new ContextCompactionSessionStore(adapter).commit(child, 2)

    const restarted = new ContextCompactionSessionStore(adapter)
    expect(restarted.loadSegments('session-1')).toEqual([child, parent])

    const duplicateResult = restarted.commit(child, 3)
    expect(duplicateResult.segment).toEqual(child)
    expect(duplicateResult.retainedSegmentIds).toEqual([child.id, parent.id])
    expect(restarted.loadSegments('session-1')).toEqual([child, parent])

    const conflictingChild = createSegment({
      id: child.id,
      parentSegmentId: parent.id,
      summary: 'Updated durable summary',
      quality: 'verified',
    })
    expect(() => restarted.commit(conflictingChild, 4))
      .toThrow(ContextCompactionCheckpointConflictError)
    expect(restarted.loadSegments('session-1')).toEqual([child, parent])
  })

  it('prunes older segments by count without crossing session ownership', () => {
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter, { maxSegments: 2 })
    store.commit(createSegment({ id: 'segment-1' }), 1)
    store.commit(createSegment({ id: 'segment-2' }), 2)
    const result = store.commit(createSegment({ id: 'segment-3' }), 3)
    store.commit(createSegment({ id: 'segment-3', sessionId: 'session-2' }), 4)

    expect(result.prunedSegmentIds).toEqual(['segment-1'])
    expect(store.loadSegments('session-1').map((segment) => segment.id))
      .toEqual(['segment-3', 'segment-2'])
    expect(store.loadSegments('session-2').map((segment) => segment.id))
      .toEqual(['segment-3'])
  })

  it('retains all 65 independent checkpoints by default and prunes when an explicit maxSegments cap is configured', () => {
    const defaultStore = new ContextCompactionSessionStore(
      new InMemoryContextCompactionSessionStorageAdapter(),
    )
    for (let index = 1; index <= 65; index += 1) {
      const committed = defaultStore.commit(createCheckpointSegment({ id: `segment-${index}` }), index)
      expect(committed.prunedSegmentIds).toEqual([])
    }
    expect(defaultStore.loadSegments('session-1')).toHaveLength(65)

    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter, { maxSegments: 64 })
    let lastResult: ReturnType<typeof store.commit> | undefined

    for (let index = 1; index <= 65; index += 1) {
      lastResult = store.commit(createCheckpointSegment({ id: `segment-${index}` }), index)
    }

    expect(lastResult?.prunedSegmentIds).toEqual(['segment-1'])
    const retained = store.loadSegments('session-1')
    expect(retained).toHaveLength(64)
    expect(retained[0]?.id).toBe('segment-65')
    expect(retained.at(-1)?.id).toBe('segment-2')
    expect(retained.every((segment) => (
      segment.replacementCheckpoint?.parentSegmentId === undefined
    ))).toBe(true)
  })

  it('prioritizes a new checkpoint dependency closure over a newer independent row', () => {
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter, { maxSegments: 2 })
    const root = createCheckpointSegment({ id: 'segment-1' })
    const independent = createCheckpointSegment({ id: 'segment-2' })
    const child = createCheckpointSegment({
      id: 'segment-3',
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      parentSegmentId: root.id,
      droppedPrefixMessageCount: 1,
    })
    store.commit(root, 1)
    store.commit(independent, 2)

    const result = store.commit(child, 3)

    expect(result.retainedSegmentIds).toEqual([child.id, root.id])
    expect(result.prunedSegmentIds).toEqual([independent.id])
    expect(store.loadSegments('session-1')).toEqual([child, root])
  })

  it('atomically rejects a required-parent closure over the limit and preserves the old chain', () => {
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter, { maxSegments: 2 })
    const root = createCheckpointSegment({ id: 'segment-1' })
    const parent = createCheckpointSegment({
      id: 'segment-2',
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      parentSegmentId: root.id,
      droppedPrefixMessageCount: 1,
    })
    const child = createCheckpointSegment({
      id: 'segment-3',
      prefixEndSequence: 3,
      prefixEndMessageId: 'message-3',
      parentSegmentId: parent.id,
      droppedPrefixMessageCount: 1,
    })
    store.commit(root, 1)
    store.commit(parent, 2)

    expect(() => store.commit(child, 3))
      .toThrow('Context compaction segment could not be retained after pruning.')

    expect(store.loadSegments('session-1')).toEqual([parent, root])
    expect(adapter.loadSegments('session-1').map((row) => row.segmentId))
      .toEqual([parent.id, root.id])
  })

  it('rejects a required parent with corrupt retained-row metadata before pruning', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
      { maxSegments: 2 },
    )
    const root = createCheckpointSegment({ id: 'segment-1' })
    const independent = createCheckpointSegment({ id: 'segment-2' })
    const child = createCheckpointSegment({
      id: 'segment-3',
      parentSegmentId: root.id,
      droppedPrefixMessageCount: 1,
    })
    store.commit(root, 1)
    store.commit(independent, 2)
    database.prepare(`
      UPDATE ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      SET segment_bytes = segment_bytes + 1
      WHERE session_id = ? AND segment_id = ?
    `).run('session-1', root.id)

    expect(() => store.commit(child, 3))
      .toThrow('Context compaction segment could not be retained after pruning.')
    expect(database.prepare(`
      SELECT segment_id AS segmentId
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ?
      ORDER BY segment_id
    `).all('session-1')).toEqual([
      { segmentId: root.id },
      { segmentId: independent.id },
    ])
    expect(store.loadSegments('session-1')).toEqual([independent])
  })

  it('prunes by aggregate session bytes while retaining the committed checkpoint', () => {
    const first = createSegment({ id: 'segment-1', summary: 'a'.repeat(600) })
    const second = createSegment({ id: 'segment-2', summary: 'b'.repeat(600) })
    const firstBytes = Buffer.byteLength(JSON.stringify(first), 'utf8')
    const secondBytes = Buffer.byteLength(JSON.stringify(second), 'utf8')
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter, {
      maxSegmentBytes: Math.max(firstBytes, secondBytes) + 1,
      maxSessionBytes: firstBytes + secondBytes - 1,
    })

    store.commit(first, 1)
    const result = store.commit(second, 2)

    expect(result.retainedSegmentIds).toEqual([second.id])
    expect(result.prunedSegmentIds).toEqual([first.id])
    expect(store.loadSegments('session-1')).toEqual([second])
  })

  it('fails closed and removes corrupt, oversized, and parent-dependent rows', () => {
    const valid = createSegment({ id: 'segment-1' })
    const invalidParent = createCheckpointSegment({ id: 'segment-2' })
    const dependent = createCheckpointSegment({
      id: 'segment-3',
      parentSegmentId: invalidParent.id,
      droppedPrefixMessageCount: 1,
    })
    const oversized = createSegment({ id: 'segment-4', summary: 'x'.repeat(2_000) })
    const validSerialized = JSON.stringify(valid)
    const corruptSerialized = '{not-json'
    const dependentSerialized = JSON.stringify(dependent)
    const oversizedSerialized = JSON.stringify(oversized)
    const rows: ContextCompactionSessionStoredRow[] = [
      {
        sessionId: 'session-1',
        segmentId: valid.id,
        parentSegmentId: null,
        serialized: validSerialized,
        byteLength: Buffer.byteLength(validSerialized, 'utf8'),
        createdAt: 1,
        updatedAt: 1,
        checkpointKind: 'history-replacement',
        prefixEndSequence: 1,
        prefixEndMessageId: 'message-1',
        sourceHistoryRevision: 0,
        projectionKey: 'projection-bound',
      },
      {
        sessionId: 'session-1',
        segmentId: invalidParent.id,
        parentSegmentId: null,
        serialized: corruptSerialized,
        byteLength: Buffer.byteLength(corruptSerialized, 'utf8'),
        createdAt: 2,
        updatedAt: 2,
        checkpointKind: 'history-replacement',
        prefixEndSequence: null,
        prefixEndMessageId: null,
        sourceHistoryRevision: null,
        projectionKey: null,
      },
      {
        sessionId: 'session-1',
        segmentId: dependent.id,
        parentSegmentId: invalidParent.id,
        serialized: dependentSerialized,
        byteLength: Buffer.byteLength(dependentSerialized, 'utf8'),
        createdAt: 3,
        updatedAt: 3,
        checkpointKind: 'history-replacement',
        prefixEndSequence: 1,
        prefixEndMessageId: 'message-1',
        sourceHistoryRevision: 0,
        projectionKey: 'projection-bound',
      },
      {
        sessionId: 'session-1',
        segmentId: oversized.id,
        parentSegmentId: null,
        serialized: oversizedSerialized,
        byteLength: Buffer.byteLength(oversizedSerialized, 'utf8'),
        createdAt: 4,
        updatedAt: 4,
        checkpointKind: 'history-replacement',
        prefixEndSequence: 1,
        prefixEndMessageId: 'message-1',
        sourceHistoryRevision: 0,
        projectionKey: 'projection-bound',
      },
    ]
    const deleted: string[] = []
    const adapter: ContextCompactionSessionStorageAdapter = {
      loadSegments: () => rows,
      commitSegment: () => ({ retainedSegmentIds: [], prunedSegmentIds: [] }),
      deleteSegments: (_sessionId, segmentIds) => deleted.push(...segmentIds),
      deleteSession: () => undefined,
    }
    const store = new ContextCompactionSessionStore(adapter, {
      maxSegmentBytes: Buffer.byteLength(validSerialized, 'utf8') + 10,
    })

    expect(store.loadSegments('session-1')).toEqual([valid])
    expect(new Set(deleted)).toEqual(new Set([
      invalidParent.id,
      dependent.id,
      oversized.id,
    ]))
  })

  it('lazily creates SQLite storage, requires initialized history state, and cascades deletion', () => {
    const database = createDatabase()
    databases.push(database)
    const adapter = new SqliteContextCompactionSessionStorageAdapter(() => database)
    const store = new ContextCompactionSessionStore(adapter)

    expect(database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?
    `).get(CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE)).toBeUndefined()
    expect(() => store.commit(createSegment({ id: 'missing-session' })))
      .toThrow(/missing its message history state/i)

    prepareSession(database)
    const parent = createSegment({ id: 'segment-1' })
    const child = createSegment({ id: 'segment-2', parentSegmentId: parent.id })
    store.commit(parent, 1)
    store.commit(child, 2)
    expect(rowCount(database)).toBe(2)
    expect(new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    ).loadSegments('session-1')).toEqual([child, parent])

    database.prepare('DELETE FROM sessions WHERE id = ?').run('session-1')
    expect(rowCount(database)).toBe(0)
  })

  it('accepts byte-identical SQLite retries and rejects same-id byte conflicts atomically', () => {
    const database = createDatabase()
    databases.push(database)
    prepareSession(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )
    const original = createSegment({ id: 'segment-immutable' })
    store.commit(original, 1)

    expect(store.commit(original, 2).segment).toEqual(original)
    expect(database.prepare(`
      SELECT updated_at AS updatedAt, segment_json AS serialized
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ? AND segment_id = ?
    `).get('session-1', original.id)).toEqual({
      updatedAt: 1,
      serialized: JSON.stringify(original),
    })

    const conflicting = createSegment({
      id: original.id,
      summary: 'Different bytes must not replace the durable checkpoint.',
    })
    expect(() => store.commit(conflicting, 3))
      .toThrow(ContextCompactionCheckpointConflictError)
    expect(store.loadSegments('session-1')).toEqual([original])
  })

  it('fails closed for new and idempotent commits when the history head is missing', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )
    const original = createSegment({ id: 'segment-before-head-loss' })
    store.commit(original, 1)
    database.prepare(`DELETE FROM ${SESSION_HISTORY_HEADS_TABLE} WHERE session_id = ?`)
      .run('session-1')

    expect(() => store.commit(createSegment({ id: 'segment-after-head-loss' }), 2))
      .toThrow(/history head/i)
    expect(() => store.commit(original, 3)).toThrow(/history head/i)
  })

  it('validates a checkpoint anchor from the canonical rollout, not the message projection', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    database.prepare('DELETE FROM messages WHERE session_id = ?').run('session-1')
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )

    expect(store.commit(createSegment({ id: 'segment-without-projection' }), 1).segment.id)
      .toBe('segment-without-projection')
  })

  it('rolls back the upsert when pruning fails and propagates the SQLite error', () => {
    const database = createDatabase()
    databases.push(database)
    prepareSession(database)
    const adapter = new SqliteContextCompactionSessionStorageAdapter(() => database)
    const store = new ContextCompactionSessionStore(adapter, { maxSegments: 1 })
    const original = createSegment({ id: 'segment-1' })
    store.commit(original, 1)
    database.exec(`
      CREATE TRIGGER fail_context_compaction_prune
      BEFORE DELETE ON ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      BEGIN
        SELECT RAISE(ABORT, 'forced prune failure');
      END;
    `)

    expect(() => store.commit(createSegment({ id: 'segment-2' }), 2))
      .toThrow(/forced prune failure/i)
    expect(rowCount(database)).toBe(1)
    expect(store.loadSegments('session-1')).toEqual([original])
  })

  it('commits a checkpoint when its source revision and prefix anchor match', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )
    const segment = createCheckpointSegment({ id: 'segment-bound' })

    expect(store.commit(segment, 1).segment).toEqual(segment)
    expect(store.loadSegments('session-1')).toEqual([segment])
    expect(database.prepare(`
      SELECT
        checkpoint_kind AS checkpointKind,
        prefix_end_sequence AS prefixEndSequence,
        prefix_end_message_id AS prefixEndMessageId,
        source_history_revision AS sourceHistoryRevision,
        projection_key AS projectionKey
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ? AND segment_id = ?
    `).get('session-1', segment.id)).toEqual({
      checkpointKind: 'history-replacement',
      prefixEndSequence: 1,
      prefixEndMessageId: 'message-1',
      sourceHistoryRevision: 0,
      projectionKey: 'projection-bound',
    })
  })

  it('rejects a checkpoint when history changed after its source revision', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )
    // Initialize the schema/state, then append strictly after the checkpoint prefix.
    store.loadSegments('session-1')
    database.prepare(`
      INSERT INTO messages (
        id, session_id, role, content, timestamp, history_sequence, is_complete
      ) VALUES (?, ?, 'user', 'message two', ?, ?, 1)
    `).run('message-2', 'session-1', 2, 2)
    database.prepare(`
      UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      SET revision = revision + 1, next_sequence = MAX(next_sequence, 3)
      WHERE session_id = ?
    `).run('session-1')

    const segment = createCheckpointSegment({ id: 'segment-bound' })
    expect(() => store.commit(segment, 1)).toThrow(ContextCompactionCheckpointConflictError)
    expect(rowCount(database)).toBe(0)
  })

  it('rejects a checkpoint whose source revision is newer than persisted history', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )

    expect(() => store.commit(createCheckpointSegment({
      id: 'segment-bound',
      sourceHistoryRevision: 1,
    }), 1)).toThrow(ContextCompactionCheckpointConflictError)
    expect(rowCount(database)).toBe(0)
  })

  it('rejects a checkpoint atomically when the prefix anchor does not match', () => {
    const database = createHistoryDatabase()
    databases.push(database)
    const store = new ContextCompactionSessionStore(
      new SqliteContextCompactionSessionStorageAdapter(() => database),
    )

    expect(() => store.commit(createCheckpointSegment({
      id: 'segment-bound',
      prefixEndMessageId: 'missing-message',
    }), 1)).toThrow(ContextCompactionCheckpointConflictError)
    expect(rowCount(database)).toBe(0)
  })

  it('propagates injected commit failures without reporting a durable result', () => {
    const error = new Error('storage unavailable')
    const commitSegment = vi.fn(() => {
      throw error
    })
    const adapter: ContextCompactionSessionStorageAdapter = {
      loadSegments: () => [],
      commitSegment,
      deleteSegments: () => undefined,
      deleteSession: () => undefined,
    }
    const store = new ContextCompactionSessionStore(adapter)

    expect(() => store.commit(createSegment({ id: 'segment-1' }))).toThrow(error)
    expect(commitSegment).toHaveBeenCalledOnce()
  })

  it('persists model-generated checkpoints without inventing a validation tier', () => {
    const commitSegment = vi.fn(() => ({ retainedSegmentIds: [], prunedSegmentIds: [] }))
    const adapter: ContextCompactionSessionStorageAdapter = {
      loadSegments: () => [],
      commitSegment,
      deleteSegments: () => undefined,
      deleteSession: () => undefined,
    }
    const store = new ContextCompactionSessionStore(adapter)
    const withoutCheckpoint = createSegment({ id: 'segment-1' })
    delete withoutCheckpoint.replacementCheckpoint
    const unchecked = {
      ...createSegment({ id: 'segment-2' }),
      quality: { status: 'unchecked' as const },
    }
    const rejected = {
      ...createSegment({ id: 'segment-3' }),
      quality: { status: 'rejected' as const },
    }

    expect(() => store.commit(withoutCheckpoint)).toThrow(/invalid durable/i)
    expect(() => store.commit(unchecked)).not.toThrow()
    expect(() => store.commit(rejected)).toThrow(/invalid durable/i)
    expect(commitSegment).toHaveBeenCalledOnce()
  })

  it('deletes one session explicitly without affecting another session', () => {
    const adapter = new InMemoryContextCompactionSessionStorageAdapter()
    const store = new ContextCompactionSessionStore(adapter)
    store.commit(createSegment({ id: 'segment-1' }), 1)
    store.commit(createSegment({ id: 'segment-1', sessionId: 'session-2' }), 2)

    store.deleteSession('session-1')

    expect(store.loadSegments('session-1')).toEqual([])
    expect(store.loadSegments('session-2')).toHaveLength(1)
  })
})

function normalizeWorkspacePath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
}

function createWorkspaceToolContext(workspaceRoot: string): ToolExecutionContext {
  return { workspaceRoot } as ToolExecutionContext
}

function resolveWorkspaceToolPath(
  context: ToolExecutionContext,
  requestedPath: string,
): ResolvedToolExecutionPath {
  const workspaceRoot = path.resolve(context.workspaceRoot ?? '')
  const absolutePath = path.resolve(requestedPath)
  const relativePath = path.relative(workspaceRoot, absolutePath).replace(/\\/g, '/') || '.'
  return {
    relativePath,
    absolutePath,
    insideWorkspace: relativePath === '.' || (!relativePath.startsWith('../') && relativePath !== '..'),
    scopeRoot: workspaceRoot,
    scopeRelativePath: relativePath,
    displayPath: relativePath,
  }
}

function createWorkspaceSidecarHost(): WorkspaceSidecarAuthorityHost {
  return {
    createReadContext: createWorkspaceToolContext,
    resolveHostWorkspaceWriteContext: createWorkspaceToolContext,
    resolvePath: (context, requestedPath) => resolveWorkspaceToolPath(context, requestedPath),
    revalidateMutationPath: (context, resolvedPath) => resolveWorkspaceToolPath(context, resolvedPath.absolutePath),
    normalizePathForComparison: normalizeWorkspacePath,
  }
}

function createWorkspaceSegment(index: number): ContextCompactionSegment {
  const sessionId = `session-${index}`
  return {
    version: 1,
    id: `segment-${index}`,
    sessionId,
    channel: 'active_compaction',
    trigger: 'auto_budget',
    scope: 'session',
    createdAt: new Date(1_800_000_000_000 + index).toISOString(),
    createdBy: 'system',
    sourceRefs: [{ kind: 'session', id: sessionId }],
    summary: `Durable summary ${index}`,
  }
}

function temporaryLedgerFiles(workspaceRoot: string): string[] {
  const ledgerRoot = getContextCompactionRoot(workspaceRoot)
  if (!fs.existsSync(ledgerRoot)) return []
  return fs.readdirSync(ledgerRoot).filter((name) => name.endsWith('.tmp'))
}

describe('context compaction store durability', () => {
  let workspaceRoot = ''
  let uninstallHost: (() => void) | undefined

  beforeEach(() => {
    workspaceRoot = fs.mkdtempSync(path.join(tmpdir(), 'hbs-context-compaction-store-'))
    uninstallHost = installWorkspaceSidecarAuthorityHost(createWorkspaceSidecarHost())
  })

  afterEach(() => {
    configureContextCompactionPersistenceHostForTest(null)
    uninstallHost?.()
    uninstallHost = undefined
    if (workspaceRoot) fs.rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('retains every session when append calls are scheduled concurrently for one workspace', async () => {
    const segments = Array.from({ length: 24 }, (_, index) => createWorkspaceSegment(index))

    await Promise.all(segments.map((segment, index) => new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        try {
          appendContextCompactionSegment(workspaceRoot, segment, { updatedAt: 2_000 + index })
          resolve()
        } catch (error) {
          reject(error)
        }
      })
    })))

    const ledger = loadContextCompactionLedger(workspaceRoot)
    expect(new Set(ledger.segments.map((segment) => segment.id))).toEqual(
      new Set(segments.map((segment) => segment.id)),
    )
    expect(new Set(ledger.segments.map((segment) => segment.sessionId))).toEqual(
      new Set(segments.map((segment) => segment.sessionId)),
    )
    expect(ledger.attachmentEdges).toHaveLength(segments.length)
    expect(() => JSON.parse(fs.readFileSync(getContextCompactionLedgerPath(workspaceRoot), 'utf8'))).not.toThrow()
    expect(temporaryLedgerFiles(workspaceRoot)).toEqual([])
  })

  it('keeps the previous ledger intact and removes its temp file when staging write fails', () => {
    const original = createWorkspaceSegment(1)
    appendContextCompactionSegment(workspaceRoot, original, { updatedAt: 1_000 })
    const ledgerPath = getContextCompactionLedgerPath(workspaceRoot)
    const originalBytes = fs.readFileSync(ledgerPath)

    configureContextCompactionPersistenceHostForTest({
      writeFileSync: () => {
        throw new Error('simulated staging write failure')
      },
    })

    expect(() => appendContextCompactionSegment(
      workspaceRoot,
      createWorkspaceSegment(2),
      { updatedAt: 2_000 },
    )).toThrow('simulated staging write failure')
    configureContextCompactionPersistenceHostForTest(null)

    expect(fs.readFileSync(ledgerPath)).toEqual(originalBytes)
    expect(loadContextCompactionLedger(workspaceRoot).segments.map((segment) => segment.id)).toEqual([
      original.id,
    ])
    expect(temporaryLedgerFiles(workspaceRoot)).toEqual([])
  })

  it('keeps the previous ledger intact and removes its temp file when atomic rename fails', () => {
    const original = createWorkspaceSegment(1)
    appendContextCompactionSegment(workspaceRoot, original, { updatedAt: 1_000 })
    const ledgerPath = getContextCompactionLedgerPath(workspaceRoot)
    const originalBytes = fs.readFileSync(ledgerPath)

    configureContextCompactionPersistenceHostForTest({
      renameSync: () => {
        throw new Error('simulated atomic rename failure')
      },
    })

    expect(() => appendContextCompactionSegment(
      workspaceRoot,
      createWorkspaceSegment(2),
      { updatedAt: 2_000 },
    )).toThrow('simulated atomic rename failure')
    configureContextCompactionPersistenceHostForTest(null)

    expect(fs.readFileSync(ledgerPath)).toEqual(originalBytes)
    expect(loadContextCompactionLedger(workspaceRoot).segments.map((segment) => segment.id)).toEqual([
      original.id,
    ])
    expect(temporaryLedgerFiles(workspaceRoot)).toEqual([])

    appendContextCompactionSegment(workspaceRoot, createWorkspaceSegment(2), { updatedAt: 3_000 })
    expect(loadContextCompactionLedger(workspaceRoot).segments.map((segment) => segment.id)).toEqual([
      'segment-2',
      original.id,
    ])
  })

  it('flushes the staging file before the atomic rename', () => {
    const calls: string[] = []
    configureContextCompactionPersistenceHostForTest({
      fsyncSync: (descriptor) => {
        calls.push('fsync')
        fs.fsyncSync(descriptor)
      },
      renameSync: (oldPath, newPath) => {
        calls.push('rename')
        fs.renameSync(oldPath, newPath)
      },
    })

    appendContextCompactionSegment(workspaceRoot, createWorkspaceSegment(1))

    expect(calls.indexOf('fsync')).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf('rename')).toBeGreaterThan(calls.indexOf('fsync'))
    expect(temporaryLedgerFiles(workspaceRoot)).toEqual([])
  })
})

function compactedResult(): ContextCompactionCommandResult {
  return {
    status: 'compacted',
    sourceTokens: 5_000,
    replacementTokens: 1_000,
    savedTokens: 4_000,
    checkpointId: 'core-checkpoint-1',
    anchorMessageId: 'core-message-2',
    reason: 'harness_core_checkpoint_persisted',
  }
}

describe('contextCompactionCommandService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    commandMocks.getSessionById.mockReturnValue({ id: 'session-1' })
    commandMocks.getDb.mockReturnValue(commandMocks.database)
    commandMocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue('core_v1')
    commandMocks.compactHbsHarnessCoreSession.mockResolvedValue(compactedResult())
  })

  it('delegates a Core-owned commit and preserves manual telemetry', async () => {
    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual({
      ...compactedResult(),
      telemetry: expect.objectContaining({
        trigger: 'manual',
        outcome: 'succeeded',
        checkpointStatus: 'persisted',
        segmentId: 'core-checkpoint-1',
        tokenStats: expect.objectContaining({
          inputTokensBefore: 5_000,
          inputTokensAfter: 1_000,
        }),
      }),
    })
    expect(commandMocks.compactHbsHarnessCoreSession).toHaveBeenCalledWith({
      sessionId: 'session-1',
      mode: 'commit',
    })
    expect(commandMocks.resolveHarnessSessionTranscriptOwnerInDatabase).toHaveBeenCalledWith(
      commandMocks.database,
      'session-1',
    )
  })

  it('delegates a Core-owned preview without adding commit telemetry', async () => {
    const previewResult: ContextCompactionCommandResult = {
      status: 'not_viable',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason: 'harness_core_preview_unavailable',
    }
    commandMocks.compactHbsHarnessCoreSession.mockResolvedValue(previewResult)

    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'preview',
    })).resolves.toEqual(previewResult)
    expect(commandMocks.compactHbsHarnessCoreSession).toHaveBeenCalledWith({
      sessionId: 'session-1',
      mode: 'preview',
    })
  })

  it('reports a Core checkpoint persistence failure in commit telemetry', async () => {
    commandMocks.compactHbsHarnessCoreSession.mockResolvedValue({
      status: 'failed',
      sourceTokens: 5_000,
      replacementTokens: 1_000,
      savedTokens: 4_000,
      reason: 'checkpoint_persistence_failed',
    })

    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'failed',
      reason: 'checkpoint_persistence_failed',
      telemetry: expect.objectContaining({
        trigger: 'manual',
        outcome: 'failed',
        checkpointStatus: 'failed',
        failureReason: 'checkpoint_persistence_failed',
      }),
    }))
  })

  it.each([
    ['unassigned_v1', 'transcript_owner_unassigned'],
    ['legacy', 'legacy_transcript_compaction_retired'],
  ] as const)('fails closed for a %s transcript', async (owner, reason) => {
    commandMocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue(owner)

    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason,
      telemetry: expect.objectContaining({
        trigger: 'manual',
        outcome: 'skipped',
        checkpointStatus: 'not_attempted',
      }),
    }))
    expect(commandMocks.compactHbsHarnessCoreSession).not.toHaveBeenCalled()
  })

  it.each([
    ['missing session', () => commandMocks.getSessionById.mockReturnValue(null), 'session_not_found'],
    ['unreadable owner', () => commandMocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockImplementation(() => {
      throw new Error('owner unavailable')
    }), 'transcript_owner_unavailable'],
  ] as const)('returns a typed failure for %s', async (_label, arrange, reason) => {
    arrange()

    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'failed',
      reason,
      telemetry: expect.objectContaining({
        outcome: 'failed',
        failureReason: reason,
      }),
    }))
    expect(commandMocks.compactHbsHarnessCoreSession).not.toHaveBeenCalled()
  })

  it('rejects a concurrent request and releases the in-flight guard afterward', async () => {
    let resolveFirst!: (value: ContextCompactionCommandResult) => void
    commandMocks.compactHbsHarnessCoreSession.mockReturnValueOnce(
      new Promise<ContextCompactionCommandResult>((resolve) => { resolveFirst = resolve }),
    )
    const first = contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })
    await vi.waitFor(() => expect(commandMocks.compactHbsHarnessCoreSession).toHaveBeenCalledOnce())

    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'failed',
      reason: 'compaction_already_in_progress',
      telemetry: expect.objectContaining({
        outcome: 'failed',
        failureReason: 'compaction_already_in_progress',
      }),
    }))
    expect(commandMocks.compactHbsHarnessCoreSession).toHaveBeenCalledOnce()

    resolveFirst(compactedResult())
    await expect(first).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))
    await expect(contextCompactionCommandService.compactContext({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))
    expect(commandMocks.compactHbsHarnessCoreSession).toHaveBeenCalledTimes(2)
  })
})

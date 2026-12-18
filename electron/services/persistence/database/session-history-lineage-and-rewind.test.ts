// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  projectModelMessages,
  resolveHarnessConfig,
  type HarnessMessage,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import { CHAT_CONTEXT_RESET_METADATA_KEY } from '@shared/chat/chatContextReset'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  clearMessages,
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getSessionHistoryRevision,
  truncateSessionMessagesFrom,
  type DbMessage,
} from './app-database'
import { admitCanonicalUserTurn } from './canonical-user-turn-admission'
import {
  CONTEXT_COMPACTION_PROJECTION_KEY,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  initializeContextCompactionSessionHistoryState,
  invalidateContextCompactionCheckpointsFromSequence,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import { insertContextCompactionCheckpointForTest } from './test-support/context-compaction-test-fixtures'
import { createHbsHarnessCoreUserMetadata } from './hbs-harness-core-presentation'
import { readHbsHarnessCoreSessionHistory } from './hbs-harness-core-session-history-read'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './hbs-harness-core-session-profile'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { ensureHbsHarnessCoreStorageSchema } from './hbs-harness-storage-schema'
import { bumpSessionHistoryRevision } from './legacy-session-history-revision'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import { MainProviderUserContentProjectionStore } from './main-provider-user-content-store'
import { resetChatSessionContext } from './session-context-reset'
import {
  appendSessionHistoryMessageSnapshot,
  assertSessionHistoryLineageDeletable,
  forkSessionHistoryRollout,
  garbageCollectUnreachableSessionHistoryRollouts,
  getSessionHistoryLineageHead,
  initializeEmptySessionHistoryLineage,
  initializeSessionHistoryLineageFromHistoryPosition,
  listSessionHistoryExternalReferences,
  materializeSessionHistoryRollout,
  rebuildCompletedMessageProjectionFromCurrentRollout,
  resetSessionHistoryLineage,
  resolveSessionHistoryPrefixBeforeSequence,
  SessionHistoryLineageIntegrityError,
  type SessionHistoryLineageMessage,
} from './session-history-lineage'
import {
  sessionHistoryMessagesEqual,
  serializeSessionHistoryMessageSnapshot,
} from './session-history-lineage-codec'
import {
  ensureSessionHistoryLineageSchema,
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_LINEAGE_SCHEMA_VERSION,
  SESSION_HISTORY_REWINDS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
} from './session-history-lineage-schema'
import {
  beginSessionHistoryRewind,
  deleteSessionHistoryRewindArchive,
  getSessionHistoryRewindStatus,
  loadSessionHistoryRewindArchivePage,
  replaceLatestSessionUserTurn,
  restoreReplacedSessionUserTurn,
  undoSessionHistoryRewind,
} from './session-history-rewind'
import {
  captureLegacyHistoryRewindAuxiliary,
  restoreLegacyHistoryRewindAuxiliary,
} from './session-history-rewind-legacy-auxiliary'
import { ensureWorkbenchSchema } from './workbench-schema'
import {
  registerMainSessionRuntimeAuthorityRevoker,
  type MainSessionRuntimeAuthorityRevocation,
} from '../session-runtime-authority-lifecycle'
import {
  loadMainProviderVisibleHistoryFromDatabase,
  loadMainProviderWorkingHistoryFromDatabase,
} from '../../chat/history/main-provider-history'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'

describe('immutable session history rollouts and lineage integrity', () => {
  let database: Database.Database

  function message(id: string, role: string, content: string, historySequence: number): SessionHistoryLineageMessage {
    return { id, sessionId: 'session-1', role, content, timestamp: historySequence, historySequence, isComplete: true }
  }

  function createSessionRow(sessionId: string): void {
    database.prepare("INSERT INTO sessions (id, title, created_at, updated_at, message_count) VALUES (?, 'History', 1, 1, 0)").run(sessionId)
    database.prepare('INSERT INTO context_compaction_session_history_state (session_id, revision, next_sequence) VALUES (?, 0, 1)').run(sessionId)
  }

  function insertProjection(value: SessionHistoryLineageMessage): void {
    database.prepare(`
      INSERT INTO messages (
        id, session_id, role, content, timestamp, history_sequence, is_complete,
        segments, tool_calls, attachments, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      value.id, value.sessionId, value.role, value.content, value.timestamp,
      value.historySequence, value.isComplete ? 1 : 0,
      value.segments ?? null, value.toolCalls ?? null, value.attachments ?? null, value.metadata ?? null,
    )
  }

  function recordMessage(value: SessionHistoryLineageMessage): void {
    appendSessionHistoryMessageSnapshot(database, { sessionId: value.sessionId, message: value, now: value.timestamp })
    insertProjection(value)
  }

  beforeEach(() => {
    database = new Database(':memory:')
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0, metadata TEXT);
      CREATE TABLE messages (
        id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
        backend_type TEXT, model_id TEXT, model_label TEXT, provider_label TEXT, thinking TEXT,
        timestamp INTEGER NOT NULL, history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
        is_complete INTEGER DEFAULT 1, agent_name TEXT, segments TEXT, tool_calls TEXT, attachments TEXT, metadata TEXT,
        PRIMARY KEY (session_id, id), UNIQUE (session_id, history_sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE TABLE context_compaction_session_history_state (
        session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, next_sequence INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `)
    ensureSessionHistoryLineageSchema(database)
    createSessionRow('session-1')
    initializeEmptySessionHistoryLineage(database, { sessionId: 'session-1', now: 1 })
  })

  afterEach(() => {
    database.close()
  })

  it('compares canonical history fields without changing snapshot equality or validation', () => {
    const first = {
      ...message('long-output', 'assistant', 'retained\n'.repeat(20_000), 1),
      metadata: JSON.stringify({ content: '\\"\n'.repeat(20_000) }),
      isComplete: 1,
      timestamp: -0,
    }
    const equivalent = { ...first, sessionId: 'fork', isComplete: true, timestamp: 0, thinking: null }
    expect(sessionHistoryMessagesEqual(first, equivalent)).toBe(true)
    for (const patch of [
      { content: first.content + 'changed' }, { metadata: first.metadata + ' ' }, { historySequence: 2 },
      { isComplete: false }, { timestamp: 1 }, { modelId: 'different-model' }, { attachments: '[]' },
    ]) {
      const changed = { ...equivalent, ...patch }
      expect(sessionHistoryMessagesEqual(first, changed)).toBe(false)
      expect(sessionHistoryMessagesEqual(first, changed)).toBe(
        serializeSessionHistoryMessageSnapshot(first) === serializeSessionHistoryMessageSnapshot(changed),
      )
    }
    expect(() => sessionHistoryMessagesEqual(first, { ...equivalent, historySequence: 0 })).toThrow()
  })

  it('appends message_snapshot_v2 rows in place without creating extra rollouts and resets cleanly', () => {
    const root = getSessionHistoryLineageHead(database, 'session-1')
    expect(root.endOrdinalExclusive).toBe(0)
    recordMessage(message('u1', 'user', 'one', 1))
    recordMessage(message('a1', 'assistant', 'two', 2))

    const head = getSessionHistoryLineageHead(database, 'session-1')
    expect(head).toMatchObject({ rolloutId: root.rolloutId, endOrdinalExclusive: 2 })
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1' }).map((item) => [item.id, item.content]))
      .toEqual([['u1', 'one'], ['a1', 'two']])
    expect(database.prepare(`SELECT COUNT(*) AS count FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}`).get()).toEqual({ count: 1 })
    expect(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_history_versions'").get()).toBeUndefined()

    const stored = database.prepare(`
      SELECT item_kind AS itemKind, payload_json AS payloadJson
      FROM ${SESSION_HISTORY_ENTRIES_TABLE} ORDER BY entry_ordinal ASC LIMIT 1
    `).get() as { itemKind: string; payloadJson: string }
    expect(stored.itemKind).toBe('message_snapshot_v2')
    expect(JSON.parse(stored.payloadJson).message).not.toHaveProperty('sessionId')

    const resetHead = resetSessionHistoryLineage(database, 'session-1', 2)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, 'session-1')
    expect(resetHead.endOrdinalExclusive).toBe(0)
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1' })).toEqual([])
    expect(database.prepare(`SELECT COUNT(*) AS count FROM ${SESSION_HISTORY_ENTRIES_TABLE}`).get()).toEqual({ count: 0 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 0 })
  })

  it('shares typed snapshots byte-for-byte across branches, copies late image CAS owners, and preserves multi-hop attachments', () => {
    const sourceMessage = {
      ...message('u1', 'user', 'one', 1),
      backendType: 'api',
      modelId: 'opaque-model-id',
      segments: '[ { "type": "tool", "toolCallId": "stable-tool-call" } ]',
      toolCalls: JSON.stringify([{
        id: 'stable-tool-call',
        name: 'read_file',
        arguments: { sessionId: 'session-1' },
        status: 'completed',
        result: 'portable result',
      }]),
      metadata: JSON.stringify({ note: 'portable', sessionId: 'session-1', approvalEvidence: { approved: true } }),
      attachments: '[ { "type": "file", "name": "opaque.txt", "token": "keep" } ]',
    }
    recordMessage(sourceMessage)
    recordMessage(message('a1', 'assistant', 'two', 2))
    const canonicalSource = materializeSessionHistoryRollout(database, { sessionId: 'session-1' })[0]!
    const source = getSessionHistoryLineageHead(database, 'session-1')

    const prepare = vi.spyOn(database, 'prepare')
    const prefix = resolveSessionHistoryPrefixBeforeSequence(database, { sessionId: 'session-1', historySequenceExclusive: 3 })
    const payloadScans = prepare.mock.calls.filter(([sql]) => sql.includes('AS payloadJson')).length
    prepare.mockRestore()
    expect(payloadScans).toBe(1)

    createSessionRow('session-2')
    const target = initializeSessionHistoryLineageFromHistoryPosition(database, {
      sessionId: 'session-2',
      historyBase: prefix.position,
      replayMessages: prefix.replayMessages,
      originSessionId: 'session-1',
      originRolloutId: source.rolloutId,
    })
    const inherited = materializeSessionHistoryRollout(database, { sessionId: 'session-2' })
    expect(target.endOrdinalExclusive).toBe(0)
    expect(inherited[0]).toMatchObject({
      id: canonicalSource.id,
      sessionId: 'session-2',
      segments: canonicalSource.segments,
      toolCalls: canonicalSource.toolCalls,
      attachments: canonicalSource.attachments,
      metadata: canonicalSource.metadata,
    })
    expect(() => materializeSessionHistoryRollout(database, {
      sessionId: 'session-2',
      rolloutId: source.rolloutId,
      endOrdinalExclusive: source.endOrdinalExclusive,
    })).toThrow(/belongs to another session/u)

    rebuildCompletedMessageProjectionFromCurrentRollout(database, 'session-2')
    expect(database.prepare("SELECT session_id AS sessionId, id, content FROM messages WHERE id = 'u1' ORDER BY session_id ASC").all())
      .toEqual([{ sessionId: 'session-1', id: 'u1', content: 'one' }, { sessionId: 'session-2', id: 'u1', content: 'one' }])

    const runtimeMeta = JSON.stringify({
      runtimeCapabilityExecution: { capabilityId: 'builtin:read_file', capabilityName: 'read_file', status: 'completed', ok: true, attachedToMessageId: 'a1' },
    })
    appendSessionHistoryMessageSnapshot(database, {
      sessionId: 'session-2',
      message: { ...message('trace-1', 'system', 'runtime observation', 3), sessionId: 'session-2', metadata: runtimeMeta },
    })
    const childPrefix = resolveSessionHistoryPrefixBeforeSequence(database, { sessionId: 'session-2', historySequenceExclusive: 4 })
    createSessionRow('session-3')
    initializeSessionHistoryLineageFromHistoryPosition(database, {
      sessionId: 'session-3',
      historyBase: childPrefix.position,
      replayMessages: childPrefix.replayMessages,
    })
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-3' }).find((item) => item.id === 'trace-1')?.metadata).toBe(runtimeMeta)

    forkSessionHistoryRollout(database, { sessionId: 'session-2', baseHistorySequenceExclusive: 1, operation: 'edit_resend', boundaryMessageId: 'u1' })
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-2' })).toEqual([])

    // Copy a late image version and its CAS owner without expanding the replay.
    const revised = {
      ...message('u1', 'user', 'one', 1),
      metadata: JSON.stringify({
        harnessCoreMessageV1: { schemaVersion: 1, content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'YWJj' } }] },
      }),
    }
    appendSessionHistoryMessageSnapshot(database, { sessionId: 'session-1', message: revised })
    createSessionRow('session-img')
    const query = vi.spyOn(database, 'prepare')
    const imgTarget = database.transaction(() => {
      const imgPrefix = resolveSessionHistoryPrefixBeforeSequence(database, {
        sessionId: 'session-1',
        historySequenceExclusive: 2,
        verifiedLastSequence: 2,
        copyPackedReplay: true,
      })
      return initializeSessionHistoryLineageFromHistoryPosition(database, {
        sessionId: 'session-img',
        historyBase: imgPrefix.position,
        replayMessages: imgPrefix.replayMessages,
        replayImageOwners: imgPrefix.replayImageOwners,
      })
    })()
    expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toHaveLength(0)
    query.mockRestore()
    expect(imgTarget.endOrdinalExclusive).toBe(1)
    database.prepare("DELETE FROM sessions WHERE id='session-1'").run()
    garbageCollectUnreachableSessionHistoryRollouts(database)
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-img' })[0]?.metadata).toBe(revised.metadata)
  })

  it('keeps referenced prefixes alive after source deletion and collects them when the last head releases them', () => {
    recordMessage(message('u1', 'user', 'one', 1))
    const sourceHead = getSessionHistoryLineageHead(database, 'session-1')
    const prefix = resolveSessionHistoryPrefixBeforeSequence(database, { sessionId: 'session-1', historySequenceExclusive: 2 })
    createSessionRow('session-2')
    initializeSessionHistoryLineageFromHistoryPosition(database, { sessionId: 'session-2', historyBase: prefix.position })

    expect(listSessionHistoryExternalReferences(database, ['session-1'])).toHaveLength(1)
    expect(() => assertSessionHistoryLineageDeletable(database, ['session-1'])).not.toThrow()

    database.prepare('DELETE FROM sessions WHERE id = ?').run('session-1')
    garbageCollectUnreachableSessionHistoryRollouts(database)
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-2' }).map((item) => [item.id, item.sessionId, item.content]))
      .toEqual([['u1', 'session-2', 'one']])
    expect(database.prepare(`SELECT rollout_id AS rolloutId FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?`).get(sourceHead.rolloutId))
      .toEqual({ rolloutId: sourceHead.rolloutId })

    resetSessionHistoryLineage(database, 'session-2')
    expect(database.prepare(`SELECT rollout_id AS rolloutId FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?`).get(sourceHead.rolloutId))
      .toBeUndefined()
  })

  it('forks prefix-backed children, replays late pre-boundary snapshots, collapses empty bases, and rebuilds projections', () => {
    const recovered = {
      ...message('a1', 'assistant', 'recovered two', 2),
      segments: '[{"type":"thinking","content":"opaque"}]',
      toolCalls: '[{"id":"provider-call","opaque":{"lease":"keep"}}]',
      attachments: '[{"type":"file","name":"typed.bin","source":"provider"}]',
      metadata: '{"providerState":{"resume":"opaque"},"approvalEvidence":{"executionId":"remove"}}',
    }
    const snapshots = [message('u1', 'user', 'one', 1), message('a1', 'assistant', 'old two', 2), message('u2', 'user', 'three', 3), recovered]
    for (const snapshot of snapshots) {
      appendSessionHistoryMessageSnapshot(database, { sessionId: 'session-1', message: snapshot })
    }
    insertProjection(snapshots[0]!)
    insertProjection(snapshots[3]!)
    insertProjection(snapshots[2]!)
    const before = getSessionHistoryLineageHead(database, 'session-1')

    const branchPrefix = resolveSessionHistoryPrefixBeforeSequence(database, { sessionId: 'session-1', historySequenceExclusive: 3 })
    createSessionRow('session-2')
    initializeSessionHistoryLineageFromHistoryPosition(database, {
      sessionId: 'session-2',
      historyBase: branchPrefix.position,
      replayMessages: branchPrefix.replayMessages,
    })
    const replayed = materializeSessionHistoryRollout(database, { sessionId: 'session-2' }).find((item) => item.id === recovered.id)
    expect(replayed).toMatchObject({
      id: recovered.id,
      sessionId: 'session-2',
      segments: recovered.segments,
      toolCalls: recovered.toolCalls,
      attachments: recovered.attachments,
      metadata: recovered.metadata,
    })

    const after = forkSessionHistoryRollout(database, {
      sessionId: 'session-1',
      baseHistorySequenceExclusive: 3,
      operation: 'revert',
      boundaryMessageId: 'u2',
    })
    expect(after.rolloutId).not.toBe(before.rolloutId)
    expect(after.endOrdinalExclusive).toBe(1)
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1' }).map((item) => item.content)).toEqual(['one', 'recovered two'])
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1', rolloutId: before.rolloutId, endOrdinalExclusive: 4 }).map((item) => item.content))
      .toEqual(['one', 'recovered two', 'three'])

    // Collapsing an empty current rollout selects the underlying non-empty base.
    const collapsedFirst = forkSessionHistoryRollout(database, { sessionId: 'session-1', baseHistorySequenceExclusive: 3, operation: 'revert' })
    const collapsedSecond = forkSessionHistoryRollout(database, { sessionId: 'session-1', baseHistorySequenceExclusive: 3, operation: 'revert' })
    expect(database.prepare(`
      SELECT history_base_rollout_id AS baseRolloutId, history_base_end_ordinal_exclusive AS baseEnd
      FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?
    `).get(collapsedSecond.rolloutId)).toEqual({ baseRolloutId: after.rolloutId, baseEnd: 1 })
    expect(collapsedFirst.endOrdinalExclusive).toBe(0)

    // Rebuilding completed projection fixes tampered/deleted rows while preserving live partial overlays.
    database.prepare("DELETE FROM messages WHERE id = 'a1'").run()
    database.prepare("UPDATE messages SET content = 'tampered' WHERE id = 'u1'").run()
    insertProjection({ ...message('a2', 'assistant', 'partial', 4), isComplete: false })
    const rebuilt = rebuildCompletedMessageProjectionFromCurrentRollout(database, 'session-1')
    expect(rebuilt).toEqual(collapsedSecond)
    expect(database.prepare("SELECT id, content, is_complete AS isComplete FROM messages WHERE session_id = 'session-1' ORDER BY history_sequence ASC").all())
      .toEqual([
        { id: 'u1', content: 'one', isComplete: 1 },
        { id: 'a1', content: 'recovered two', isComplete: 1 },
        { id: 'a2', content: 'partial', isComplete: 0 },
      ])
  })

  it('iteratively resolves deep chains and fails closed on corrupt payloads, cycles, missing heads/rollouts, or unsupported kinds', () => {
    const root = getSessionHistoryLineageHead(database, 'session-1')
    const insertRollout = database.prepare(`
      INSERT INTO ${SESSION_HISTORY_ROLLOUTS_TABLE} (
        rollout_id, session_id, history_base_rollout_id,
        history_base_end_ordinal_exclusive, operation_kind, schema_version, created_at
      ) VALUES (?, 'session-1', ?, 0, 'revert', ?, ?)
    `)
    let prior = root.rolloutId
    for (let index = 0; index < 256; index += 1) {
      const rolloutId = `deep-rollout-${index}`
      insertRollout.run(rolloutId, prior, SESSION_HISTORY_LINEAGE_SCHEMA_VERSION, index)
      prior = rolloutId
    }
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1', rolloutId: prior, endOrdinalExclusive: 0 })).toEqual([])

    database.prepare(`UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE} SET history_base_rollout_id = ?, history_base_end_ordinal_exclusive = 0 WHERE rollout_id = ?`).run(prior, root.rolloutId)
    expect(() => materializeSessionHistoryRollout(database, { sessionId: 'session-1', rolloutId: prior, endOrdinalExclusive: 0 })).toThrow(SessionHistoryLineageIntegrityError)

    database.prepare(`UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE} SET history_base_rollout_id = NULL, history_base_end_ordinal_exclusive = NULL WHERE rollout_id = ?`).run(root.rolloutId)
    expect(() => materializeSessionHistoryRollout(database, { sessionId: 'session-1', rolloutId: root.rolloutId, endOrdinalExclusive: 1 })).toThrow(/exceeds rollout/u)

    recordMessage(message('u1', 'user', 'one', 1))
    database.prepare(`UPDATE ${SESSION_HISTORY_ENTRIES_TABLE} SET payload_json = '{bad json'`).run()
    expect(() => materializeSessionHistoryRollout(database, { sessionId: 'session-1' })).toThrow(/invalid message snapshot/u)

    database.prepare(`UPDATE ${SESSION_HISTORY_ENTRIES_TABLE} SET payload_json = '{}', item_kind = 'future_item_v2'`).run()
    expect(() => materializeSessionHistoryRollout(database, { sessionId: 'session-1' })).toThrow(/unsupported entry kind/u)

    database.prepare(`UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE} SET schema_version = 99 WHERE rollout_id = ?`).run(root.rolloutId)
    expect(() => materializeSessionHistoryRollout(database, { sessionId: 'session-1' })).toThrow(/unsupported schema/u)
    database.prepare(`UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE} SET schema_version = ? WHERE rollout_id = ?`).run(SESSION_HISTORY_LINEAGE_SCHEMA_VERSION, root.rolloutId)

    database.pragma('ignore_check_constraints = ON')
    database.prepare(`UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE} SET operation_kind = 'migration' WHERE rollout_id = ?`).run(root.rolloutId)
    database.pragma('ignore_check_constraints = OFF')
    expect(() => getSessionHistoryLineageHead(database, 'session-1')).toThrow(/unsupported operation/u)

    database.pragma('foreign_keys = OFF')
    database.prepare(`DELETE FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?`).run(root.rolloutId)
    database.pragma('foreign_keys = ON')
    expect(() => getSessionHistoryLineageHead(database, 'session-1')).toThrow(/rollout .* is missing/u)
    expect(() => resetSessionHistoryLineage(database, 'session-1')).toThrow(/rollout .* is missing/u)

    database.prepare(`DELETE FROM ${SESSION_HISTORY_HEADS_TABLE} WHERE session_id = 'session-1'`).run()
    expect(() => getSessionHistoryLineageHead(database, 'session-1')).toThrow(SessionHistoryLineageIntegrityError)
    expect(() => appendSessionHistoryMessageSnapshot(database, { sessionId: 'session-1', message: message('a1', 'assistant', 'must fail', 2) })).toThrow(SessionHistoryLineageIntegrityError)
    expect(() => resetSessionHistoryLineage(database, 'session-1')).toThrow(SessionHistoryLineageIntegrityError)
  })
})

describe('Host-owned reversible edit rewind, context reset, and auxiliary integrity guards', () => {
  const artifactParent = path.resolve('.tmp/test-artifacts')
  const quote = {
    sourceRole: 'assistant',
    sourceMessageId: 'a1',
    sourceLabel: 'earlier answer',
    scope: 'selection',
    text: '  quoted passage\r\n',
    source: { kind: 'web', url: 'https://example.com/review?mode=full#detail', capturedAt: 1234, selector: '#selected' },
    annotation: { id: 'ann-1', note: '  retained comment\r\n' },
  } as const

  beforeEach(() => {
    fs.mkdirSync(artifactParent, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(artifactParent, 'chat-history-rewind-'))
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(storage.root) === artifactParent) await fs.promises.rm(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function seedLegacy(sessionId = 'legacy', turns = 3): DbMessage[] {
    createSession({ id: sessionId, title: 'History', createdAt: 1, updatedAt: 1, metadata: { futureSessionField: { keep: true } } })
    const messages: DbMessage[] = Array.from({ length: turns }, (_, index) => [
      {
        id: `u${index + 1}`,
        sessionId,
        role: 'user',
        content: `question ${index + 1}`,
        timestamp: index * 2 + 1,
        isComplete: true,
        metadata: JSON.stringify({ futureMessageField: { keep: true }, [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion: 1, quotes: [quote] } }),
        attachments: JSON.stringify([{ type: 'file', name: 'note.txt', mimeType: 'text/plain', content: 'cHJlc2VydmVkIGZpbGU=' }]),
      },
      { id: `a${index + 1}`, sessionId, role: 'assistant', content: `answer ${index + 1}`, timestamp: index * 2 + 2, isComplete: true },
    ]).flat()
    appendLegacySessionHistoryForTest(sessionId, messages)
    return getMessages(sessionId)
  }

  function begin(sessionId: string, userMessageId: string, requestId: string = randomUUID()) {
    return beginSessionHistoryRewind({ sessionId, userMessageId, requestId, expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
  }

  function undo(sessionId: string, rewindId: string) {
    return undoSessionHistoryRewind({ sessionId, rewindId, expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
  }

  function newUser(sessionId: string, messageId = 'new-user') {
    return { sessionId, messageId, displayContent: 'new direction', modelContent: 'new direction', attachments: [], quotes: [quote] }
  }

  function text(value: string) { return { type: 'text' as const, text: value } }

  async function seedCore(sessionId = 'core'): Promise<HarnessSessionSnapshot> {
    createSession({ id: sessionId, title: 'Core history', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const messages: HarnessMessage[] = [
      { id: 'u1', role: 'user', content: [text('first input')], createdAt: 1 },
      { id: 'a1', role: 'assistant', content: [text('first answer')], createdAt: 2 },
      {
        id: 'u2', role: 'user', createdAt: 3,
        content: [text('provider-visible quote and question'), { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' }, name: 'image.png' }],
        metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'visible question', userMessageId: 'u2', quotes: [quote] }),
      },
      { id: 'call', role: 'assistant', content: [], createdAt: 4, toolCalls: [{ id: 'call-id', name: 'lookup', arguments: {}, argumentsJson: '{}' }] },
      { id: 'tool-result', role: 'tool', content: [text('lookup response')], createdAt: 5, toolResult: { callId: 'call-id', toolName: 'lookup', status: 'completed', isError: false } },
      { id: 'a2', role: 'assistant', content: [text('second answer')], createdAt: 6 },
    ]
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 6, modelId: 'model', systemPrompt: 'original system context',
      metadata: { futureCoreMetadata: { preserved: true } }, messages,
      turns: [
        { id: 'turn-1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'] },
        { id: 'turn-2', status: 'completed', startedAt: 3, completedAt: 6, inputMessageId: 'u2', assistantMessageId: 'a2', outputMessageIds: ['call', 'tool-result', 'a2'] },
      ],
      contextCheckpoints: [{
        id: 'checkpoint', createdAt: 6, sourceMessageCount: 6, sourceMessageIds: messages.map((m) => m.id),
        summary: [text('summary of the original history')], estimatedTokensBefore: 100, estimatedTokensAfter: 20, metadata: { futureCheckpointField: 'preserved' },
      }],
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)
    return snapshot
  }

  it('persists context reset across reload/rewind/undo and refuses busy or stale reset requests', async () => {
    const initial = await seedCore('reset-core')
    const canonical = getMessages(initial.id)
    const request = { sessionId: initial.id, requestId: randomUUID(), expectedHistoryRevision: getSessionHistoryRevision(initial.id) }

    const gate = tryAcquireMainSessionOperation({ sessionId: initial.id, owner: 'chat_dispatch' })
    if (!gate.ok) throw new Error('Expected a dispatch lease')
    try { expect(resetChatSessionContext(request)).toMatchObject({ ok: false, error: { code: 'busy' } }) } finally { gate.lease.release() }
    expect(resetChatSessionContext({ ...request, expectedHistoryRevision: request.expectedHistoryRevision + 1 })).toMatchObject({ ok: false, error: { code: 'conflict' } })

    const result = resetChatSessionContext(request)
    expect(result).toMatchObject({ ok: true, value: { changed: true, messageCount: 5, historyRevision: request.expectedHistoryRevision + 1 } })
    if (!result.ok) throw new Error(result.error.message)
    expect(getMessages(initial.id)).toEqual(canonical)
    expect(result.value.messagePage.messages.at(-1)?.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY]).toEqual(result.value.contextReset)
    expect(loadMainProviderVisibleHistoryFromDatabase({ sessionId: initial.id, backendType: 'native_agent', content: '', pendingCurrentUser: true }).history).toEqual([])
    await closeDatabase()
    const reloaded = (await new HbsHarnessStorage({ resolveDatabase: getDb }).load(initial.id))!
    expect(reloaded).toMatchObject({ messages: initial.messages, turns: initial.turns, metadata: initial.metadata })
    expect(reloaded.contextCheckpoints[0]).toEqual(initial.contextCheckpoints[0])
    expect(projectModelMessages(reloaded, resolveHarnessConfig())).toEqual([])
    expect(readHbsHarnessCoreSessionHistory({ sessionId: initial.id }).messages.at(-1)?.metadata).toContain(CHAT_CONTEXT_RESET_METADATA_KEY)
    expect(resetChatSessionContext(request)).toMatchObject({ ok: true, value: { changed: false, contextReset: result.value.contextReset } })

    const rewound = begin(initial.id, 'u2')
    expect(projectModelMessages((await new HbsHarnessStorage({ resolveDatabase: getDb }).load(initial.id))!, resolveHarnessConfig())).toHaveLength(2)
    expect(loadSessionHistoryRewindArchivePage({ sessionId: initial.id, rewindId: rewound.rewindStatus.pending!.rewindId }).messagePage.messages.map((m) => m.id)).toEqual(['u2', 'call', 'a2'])
    undo(initial.id, rewound.rewindStatus.pending!.rewindId)
    const restored = (await new HbsHarnessStorage({ resolveDatabase: getDb }).load(initial.id))!
    expect(restored.messages).toEqual(initial.messages)
    expect(projectModelMessages(restored, resolveHarnessConfig())).toEqual([])
  })

  it('archives, expands, undoes, and pages legacy rewinds across restart without touching user files', async () => {
    const original = seedLegacy()
    const userFile = path.join(storage.root, 'work.txt')
    fs.writeFileSync(userFile, 'the already applied file change')

    const first = begin('legacy', 'u3', 'first-request')
    const second = begin('legacy', 'u2', 'second-request')
    expect(second.rewindStatus.pending).toMatchObject({
      archivedTurnCount: 2,
      userMessageId: 'u2',
      prefixAnchorMessageId: 'a1',
      draft: { content: 'question 2', attachments: [{ name: 'note.txt', content: 'cHJlc2VydmVkIGZpbGU=' }], quotes: [quote] },
    })
    expect(second.messagePage.messages.map((m) => m.id)).toEqual(['u1', 'a1'])
    expect(loadSessionHistoryRewindArchivePage({ sessionId: 'legacy', rewindId: second.rewindStatus.pending!.rewindId }).messagePage.messages.map((m) => m.id))
      .toEqual(['u2', 'a2', 'u3', 'a3'])

    const replay = beginSessionHistoryRewind({ sessionId: 'legacy', userMessageId: 'u3', requestId: 'first-request', expectedHistoryRevision: 0 })
    expect(replay.rewindStatus.pending?.rewindId).toBe(second.rewindStatus.pending?.rewindId)
    expect(() => beginSessionHistoryRewind({ sessionId: 'legacy', userMessageId: 'u1', requestId: 'first-request', expectedHistoryRevision: replay.historyRevision })).toThrow(/request id/)
    expect(() => undo('legacy', first.rewindStatus.pending!.rewindId)).toThrow(/no longer/)

    const third = begin('legacy', 'u1')
    expect(third.rewindStatus.pending).toMatchObject({ archivedTurnCount: 3, prefixAnchorMessageId: null })
    expect(third.messagePage.messages).toEqual([])
    garbageCollectUnreachableSessionHistoryRollouts(getDb())
    await closeDatabase()
    expect(getSessionHistoryRewindStatus('legacy').rewindStatus.pending?.rewindId).toBe(third.rewindStatus.pending!.rewindId)
    expect(loadSessionHistoryRewindArchivePage({ sessionId: 'legacy', rewindId: third.rewindStatus.pending!.rewindId }).messagePage.messages).toHaveLength(6)

    const restored = undo('legacy', third.rewindStatus.pending!.rewindId)
    expect(restored.rewindStatus).toEqual({ pending: null, markers: [] })
    expect(getMessages('legacy')).toEqual(original)
    expect(fs.readFileSync(userFile, 'utf8')).toBe('the already applied file change')
    expect(undoSessionHistoryRewind({ sessionId: 'legacy', rewindId: third.rewindStatus.pending!.rewindId, expectedHistoryRevision: third.historyRevision }).messagePage.messages)
      .toEqual(restored.messagePage.messages)

    // Paging a long archived suffix excludes newly admitted branch rows.
    seedLegacy('paged', 80)
    const pagedRewindId = begin('paged', 'u2').rewindStatus.pending!.rewindId
    admitCanonicalUserTurn(newUser('paged'))
    const ids: string[] = []
    let beforeMessageId: string | undefined
    do {
      const page = loadSessionHistoryRewindArchivePage({ sessionId: 'paged', rewindId: pagedRewindId, beforeMessageId }).messagePage
      ids.unshift(...page.messages.map((m) => m.id))
      beforeMessageId = page.hasMore ? page.messages[0]?.id : undefined
    } while (beforeMessageId)
    expect(ids).toHaveLength(158)
    expect(ids.slice(0, 2)).toEqual(['u2', 'a2'])
    expect(ids.at(-1)).toBe('a80')
    expect(ids).not.toContain('new-user')
  })

  it('commits rewind atomically with new user input, protects leases/revisions/future versions, and clears on privacy reset', async () => {
    seedLegacy()
    const lease = tryAcquireMainSessionOperation({ sessionId: 'legacy', owner: 'chat_dispatch' })
    if (!lease.ok) throw new Error('Expected dispatch lease')
    try { expect(() => begin('legacy', 'u2')).toThrow(/current session operation/) } finally { lease.lease.release() }
    expect(() => beginSessionHistoryRewind({ sessionId: 'legacy', userMessageId: 'u2', requestId: 'stale', expectedHistoryRevision: 0 })).toThrow(/history changed/)

    const changed = begin('legacy', 'u2')
    const rewindId = changed.rewindStatus.pending!.rewindId
    expect(() => undoSessionHistoryRewind({ sessionId: 'legacy', rewindId, expectedHistoryRevision: changed.historyRevision - 1 })).toThrow(/history changed/)

    getDb().exec("CREATE TRIGGER reject_rewind_admission BEFORE INSERT ON messages WHEN NEW.id = 'failed-user' BEGIN SELECT RAISE(ABORT, 'admission_failed'); END;")
    expect(() => admitCanonicalUserTurn(newUser('legacy', 'failed-user'))).toThrow('admission_failed')
    getDb().exec('DROP TRIGGER reject_rewind_admission')
    expect(getSessionHistoryRewindStatus('legacy').rewindStatus.pending?.rewindId).toBe(rewindId)
    expect(() => admitCanonicalUserTurn(newUser('legacy', 'u2'))).toThrow(/rewound/)

    const admission = admitCanonicalUserTurn(newUser('legacy'))
    expect(admission.messagePage.rewindStatus).toMatchObject({ pending: null, markers: [{ rewindId, status: 'committed', committedMessageId: 'new-user' }] })
    expect(() => undo('legacy', rewindId)).toThrow(/no longer/)
    expect(loadSessionHistoryRewindArchivePage({ sessionId: 'legacy', rewindId }).messagePage.messages.map((m) => m.id)).toEqual(['u2', 'a2', 'u3', 'a3'])

    clearMessages('legacy')
    expect(getSessionHistoryRewindStatus('legacy').rewindStatus).toEqual({ pending: null, markers: [] })
    expect(() => loadSessionHistoryRewindArchivePage({ sessionId: 'legacy', rewindId })).toThrow(/not found/)

    // Truncate invalidates undo; future rewind schema versions stay untouched.
    seedLegacy('future-guard')
    const guardRewindId = begin('future-guard', 'u2').rewindStatus.pending!.rewindId
    getDb().prepare(`UPDATE ${SESSION_HISTORY_REWINDS_TABLE} SET schema_version = 2, auxiliary_json = ? WHERE rewind_id = ?`).run('{"future":"keep"}', guardRewindId)
    expect(() => undo('future-guard', guardRewindId)).toThrow(/unsupported/)
    expect(() => admitCanonicalUserTurn(newUser('future-guard'))).toThrow(/unsupported/)
    expect(getDb().prepare(`SELECT schema_version, auxiliary_json FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE rewind_id = ?`).get(guardRewindId))
      .toEqual({ schema_version: 2, auxiliary_json: '{"future":"keep"}' })

    seedLegacy('truncate-guard')
    const truncRewindId = begin('truncate-guard', 'u2').rewindStatus.pending!.rewindId
    truncateSessionMessagesFrom({ sessionId: 'truncate-guard', messageId: 'u1' })
    expect(() => undo('truncate-guard', truncRewindId)).toThrow(/Another history operation/)
    clearMessages('truncate-guard')
    expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE session_id = 'truncate-guard'`).get()).toEqual({ count: 0 })
  })

  it('restores legacy Provider-visible bytes and compaction checkpoints after undo and rejects corrupt/tampered auxiliary state', async () => {
    const sessionId = 'legacy-projection-undo'
    const messages = seedLegacy(sessionId)
    const target = messages.find((m) => m.id === 'u2')!
    const projection = new MainProviderUserContentProjectionStore(getDb)
    const summarySafeContent = 'question 2\nText attachment: original full document\nQuoted reference: exact original bytes'
    const providerContent = `${summarySafeContent}\n<host_context>original hydrated context</host_context>`
    projection.commitVerified({
      sessionId, messageId: target.id, historySequence: target.historySequence!,
      expectedHistoryRevision: getSessionHistoryRevision(sessionId), expectedPersistedContent: target.content, summarySafeContent, providerContent,
    })
    const segment = {
      version: 1, id: 'original-compaction', sessionId, channel: 'active_compaction', trigger: 'auto_budget', scope: 'message_range',
      createdAt: new Date(10).toISOString(), createdBy: 'agent', sourceRefs: [{ kind: 'message', id: 'a2' }],
      summary: 'Original first two turns summary', quality: { status: 'unchecked', futureQualityField: 'keep' }, futureSegmentField: { original: true },
      replacementCheckpoint: {
        kind: 'history-replacement' as const, sourceHistoryRevision: getSessionHistoryRevision(sessionId), prefixEndSequence: 4, prefixEndMessageId: 'a2',
        rawHistoryPrefixMessageCount: 4, retainedTailMessageCount: 2, projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY,
        retainedMessageRefs: [{ messageId: 'u2', historySequence: 3 }], futureCheckpointField: 'keep',
      },
    }
    insertContextCompactionCheckpointForTest(getDb(), segment, 10)
    const query = { sessionId, content: 'next question', rawUserContent: 'next question', userMessageId: 'not-yet-admitted', pendingCurrentUser: true }
    const originalProviderHistory = loadMainProviderVisibleHistoryFromDatabase(query).history
    const originalWorking = loadMainProviderWorkingHistoryFromDatabase({ ...query, projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, allowAutomaticReplacement: true })
    expect(originalProviderHistory.some((m) => m.content === providerContent)).toBe(true)
    expect(originalWorking.replacement).toBeDefined()

    const changed = begin(sessionId, 'u2')
    expect(loadMainProviderVisibleHistoryFromDatabase(query).history.some((m) => m.content === providerContent)).toBe(false)
    await closeDatabase()
    const restored = undo(sessionId, changed.rewindStatus.pending!.rewindId)
    expect(loadMainProviderVisibleHistoryFromDatabase(query).history).toEqual(originalProviderHistory)
    const restoredWorking = loadMainProviderWorkingHistoryFromDatabase({ ...query, projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, allowAutomaticReplacement: true })
    expect(restoredWorking.replacement).toBeDefined()
    expect(restoredWorking.history).toEqual(originalWorking.history)
    const checkpoint = getDb().prepare(`SELECT segment_json AS value FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = ? AND segment_id = ?`).get(sessionId, segment.id) as { value: string }
    expect(JSON.parse(checkpoint.value)).toEqual({
      ...segment,
      replacementCheckpoint: { ...segment.replacementCheckpoint, sourceHistoryRevision: restored.historyRevision },
    })

    // Auxiliary low-level integrity guards: transaction-required, corrupt source, tampered restore, rebind mismatch, unsupported version.
    const mem = new Database(':memory:')
    try {
      mem.pragma('foreign_keys = ON')
      ensureWorkbenchSchema(mem)
      const memSession = 'aux-session'
      const auxMsgs = Array.from({ length: 4 }, (_, i) => ({
        id: `m${i + 1}`, sessionId: memSession, role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Visible ${i + 1}`, timestamp: i + 1, historySequence: i + 1, isComplete: true,
      }))
      mem.transaction(() => {
        mem.prepare('INSERT INTO sessions (id, title, created_at, updated_at, message_count) VALUES (?, ?, 1, 4, 4)').run(memSession, 'Aux')
        mem.prepare('INSERT INTO session_security_instances VALUES (?, ?)').run(memSession, '00000000000000000000000000000001')
        initializeContextCompactionSessionHistoryState(mem, memSession)
        initializeEmptySessionHistoryLineage(mem, { sessionId: memSession, now: 1 })
        for (const msg of auxMsgs) {
          appendSessionHistoryMessageSnapshot(mem, { sessionId: memSession, message: msg, now: msg.timestamp })
          bumpSessionHistoryRevision(mem, memSession, msg.historySequence + 1)
        }
        rebuildCompletedMessageProjectionFromCurrentRollout(mem, memSession)
      })()
      const auxProj = new MainProviderUserContentProjectionStore(() => mem)
      for (const msg of auxMsgs.filter((m) => m.role === 'user')) {
        auxProj.commitVerified({
          sessionId: memSession, messageId: msg.id, historySequence: msg.historySequence,
          expectedHistoryRevision: requireContextCompactionSessionHistoryState(mem, memSession).revision,
          expectedPersistedContent: msg.content, summarySafeContent: `${msg.content} safe`, providerContent: `${msg.content} provider`, now: 10,
        })
      }
      insertContextCompactionCheckpointForTest(mem, {
        version: 1, id: 'cp-2', sessionId: memSession, channel: 'active_compaction', trigger: 'auto_budget', scope: 'message_range',
        createdAt: new Date(10).toISOString(), createdBy: 'agent', sourceRefs: [{ kind: 'message', id: 'm2' }], summary: 's',
        replacementCheckpoint: {
          kind: 'history-replacement', sourceHistoryRevision: requireContextCompactionSessionHistoryState(mem, memSession).revision,
          prefixEndSequence: 2, prefixEndMessageId: 'm2', rawHistoryPrefixMessageCount: 2, retainedTailMessageCount: 2,
          projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, retainedMessageRefs: [{ messageId: 'm1', historySequence: 1 }],
        },
      }, 12)
      const originalHead = getSessionHistoryLineageHead(mem, memSession)
      expect(() => captureLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, messages: auxMsgs })).toThrow('transaction_required')
      const captured = mem.transaction(() => captureLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, messages: auxMsgs }))()
      expect(() => restoreLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, state: captured })).toThrow('transaction_required')
      expect(() => mem.transaction(() => restoreLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, state: { ...captured, schemaVersion: 2 } }))()).toThrow('auxiliary version or session')

      mem.transaction(() => {
        forkSessionHistoryRollout(mem, { sessionId: memSession, baseHistorySequenceExclusive: 3, boundaryMessageId: 'm3', operation: 'revert', now: 20 })
        rebuildCompletedMessageProjectionFromCurrentRollout(mem, memSession)
        invalidateContextCompactionCheckpointsFromSequence(mem, memSession, 3)
        bumpSessionHistoryRevision(mem, memSession)
      })()
      const restoreInTx = (state: unknown) => mem.transaction(() => {
        forkSessionHistoryRollout(mem, { sessionId: memSession, historyBase: { rolloutId: originalHead.rolloutId, endOrdinalExclusive: originalHead.endOrdinalExclusive }, boundaryMessageId: 'm3', operation: 'revert', now: 30 })
        rebuildCompletedMessageProjectionFromCurrentRollout(mem, memSession)
        invalidateContextCompactionCheckpointsFromSequence(mem, memSession, 1)
        bumpSessionHistoryRevision(mem, memSession)
        restoreLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, state })
      })()
      expect(() => restoreInTx({
        ...captured,
        userContentProjections: captured.userContentProjections.map((p) => ({ ...p, providerContent: 'tampered bytes' })),
      })).toThrow('failed integrity validation')
      expect(materializeSessionHistoryRollout(mem, { sessionId: memSession }).map((m) => m.id)).toEqual(['m1', 'm2'])

      expect(() => restoreInTx({
        ...captured,
        checkpoints: captured.checkpoints.map((row) => {
          const parsed = JSON.parse(row.serialized)
          parsed.replacementCheckpoint.prefixEndMessageId = 'm4'
          return { ...row, serialized: JSON.stringify(parsed) }
        }),
      })).toThrow('checkpoint message binding')
      expect(materializeSessionHistoryRollout(mem, { sessionId: memSession })).toHaveLength(2)

      restoreInTx(captured)
      mem.prepare(`UPDATE ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} SET provider_content = 'corrupt' WHERE message_id = 'm3'`).run()
      expect(() => mem.transaction(() => captureLegacyHistoryRewindAuxiliary(mem, { sessionId: memSession, messages: auxMsgs }))()).toThrow('failed integrity validation')
    } finally {
      mem.close()
    }
  })

  it('restores Core snapshots, preserves checkpoint read proofs across rewinds, and rejects stale pre-rewind writers', async () => {
    const initial = await seedCore()
    const db = getDb()
    const prefix = db.prepare('SELECT prefix_json FROM hbs_core_checkpoint_read_proof_payloads WHERE session_id=?').pluck().get('core')
    ensureHbsHarnessCoreStorageSchema(db)
    ensureHbsHarnessCoreStorageSchema(db)
    expect(db.prepare("SELECT wr FROM pragma_table_list WHERE name='hbs_core_checkpoint_read_proof_payloads'").pluck().get()).toBe(0)
    expect(db.prepare("SELECT 1 FROM pragma_table_info('hbs_core_checkpoint_read_proofs') WHERE name='prefix_json'").get()).toBeUndefined()
    expect(db.prepare('SELECT prefix_json FROM hbs_core_checkpoint_read_proof_payloads WHERE session_id=?').pluck().get('core')).toBe(prefix)

    const first = begin('core', 'u2')
    expect(first.rewindStatus.pending?.draft).toMatchObject({
      content: 'visible question',
      quotes: [quote],
      attachments: [{ name: 'image.png', content: 'aGVsbG8=' }],
    })
    const expanded = begin('core', 'u1')
    expect(expanded.messagePage.messages).toEqual([])
    await closeDatabase()
    undo('core', expanded.rewindStatus.pending!.rewindId)
    const owner = new HbsHarnessStorage({ resolveDatabase: getDb })
    const restored = await owner.load('core')
    expect(restored).toMatchObject({ modelId: initial.modelId, systemPrompt: initial.systemPrompt, metadata: initial.metadata })
    expect(restored?.messages).toEqual(initial.messages)
    expect(restored?.turns).toEqual(initial.turns)
    expect(restored?.contextCheckpoints).toEqual(initial.contextCheckpoints)

    // Stale pre-rewind writer fails; failed Core admission retains pending undo; valid save commits.
    const changed = begin('core', 'u2')
    const rewindId = changed.rewindStatus.pending!.rewindId
    await expect(owner.save({ ...initial, revision: 1, updatedAt: 10 }, 0)).rejects.toThrow()
    const current = (await owner.load('core'))!
    const next: HarnessSessionSnapshot = {
      ...current,
      revision: current.revision + 1,
      updatedAt: current.updatedAt + 1,
      messages: [...current.messages, { id: 'new-core-user', role: 'user', content: [text('new question')], createdAt: current.updatedAt + 1 }],
      turns: [...current.turns, { id: 'new-core-turn', status: 'running', startedAt: current.updatedAt + 1, inputMessageId: 'new-core-user', outputMessageIds: [] }],
    }
    getDb().exec("CREATE TRIGGER reject_core_rewind_admission BEFORE INSERT ON messages WHEN NEW.id = 'new-core-user' BEGIN SELECT RAISE(ABORT, 'core_admission_failed'); END;")
    await expect(owner.save(next, current.revision)).rejects.toThrow('core_admission_failed')
    getDb().exec('DROP TRIGGER reject_core_rewind_admission')
    expect(getSessionHistoryRewindStatus('core').rewindStatus.pending?.rewindId).toBe(rewindId)
    await owner.save(next, current.revision)
    expect(getSessionHistoryRewindStatus('core').rewindStatus).toMatchObject({ pending: null, markers: [{ status: 'committed', committedMessageId: 'new-core-user' }] })
    expect(() => undo('core', rewindId)).toThrow(/no longer/)

    // Verified checkpoint prefix survives replacement, second rewind, and undo without recomputation.
    const sessionId = 'retained-checkpoint'
    const seeded = await seedCore(sessionId)
    const activeDb = getDb()
    activeDb.exec(`
      CREATE TRIGGER forbid_rewind_prefix_update BEFORE UPDATE OF prefix_json ON hbs_core_checkpoint_read_proof_payloads
      WHEN OLD.checkpoint_id = 'checkpoint' BEGIN SELECT RAISE(ABORT, 'rewind recomputed the checkpoint prefix'); END;
      CREATE TRIGGER forbid_retained_turn_delete BEFORE DELETE ON hbs_harness_core_turns
      WHEN OLD.turn_id = 'turn-1' BEGIN SELECT RAISE(ABORT, 'rewind rewrote a retained turn'); END;
    `)
    const tailMessages: HarnessMessage[] = (['u3', 'a3', 'u4', 'a4'] as const).map((id, i) => ({
      id,
      role: i % 2 === 0 ? 'user' : 'assistant',
      createdAt: 7 + i,
      content: [text('tail')],
    }))
    await owner.save({
      ...seeded,
      revision: 1,
      updatedAt: 10,
      messages: [...seeded.messages, ...tailMessages],
      turns: [...seeded.turns, ...[3, 4].map((i, offset) => ({
        id: `turn-${i}`,
        status: 'completed' as const,
        startedAt: 7 + offset * 2,
        completedAt: 8 + offset * 2,
        inputMessageId: `u${i}`,
        assistantMessageId: `a${i}`,
        outputMessageIds: [`a${i}`],
      }))],
    }, 0)
    const reader = new HbsHarnessStorage({ resolveDatabase: getDb })
    const fullLoad = vi.spyOn(reader, 'load')
    const readProof = () => activeDb.prepare(`
      SELECT valid, core_revision, history_revision, rollout_id, prefix_json, next_sequence, visible_message_count
      FROM hbs_core_checkpoint_read_proofs
      JOIN hbs_core_checkpoint_read_proof_payloads USING(session_id, checkpoint_id, source_message_count)
      WHERE session_id = ?
    `).get(sessionId) as { valid: number; rollout_id: string; prefix_json: string }
    const originalProof = readProof()
    const replaced = replaceLatestSessionUserTurn({ sessionId, userMessageId: 'u4' })
    expect(readProof()).toMatchObject({ valid: 1, core_revision: 2, next_sequence: 9, history_revision: replaced.historyRevision, visible_message_count: replaced.messageCount, prefix_json: originalProof.prefix_json })
    expect((await reader.loadForTurn(sessionId))?.messages).toHaveLength(8)
    const secondRewind = begin(sessionId, 'u3')
    expect(readProof()).toMatchObject({ valid: 1, core_revision: 3, next_sequence: 7, history_revision: secondRewind.historyRevision, prefix_json: originalProof.prefix_json })
    const undone = undo(sessionId, secondRewind.rewindStatus.pending!.rewindId)
    expect(readProof()).toMatchObject({ valid: 1, core_revision: 4, next_sequence: 11, history_revision: undone.historyRevision, prefix_json: originalProof.prefix_json })
    expect((await reader.loadForTurn(sessionId))?.messages).toHaveLength(10)
    expect(fullLoad).not.toHaveBeenCalled()
  })

  it('replaces/restores latest user turns, deletes replaced archives cleanly, and emits steering rewind revocations', async () => {
    const original = seedLegacy()
    expect(() => replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u2' })).toThrow(/latest user message/)
    const replaced = replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u3' })
    expect(replaced.messagePage.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
    await closeDatabase()
    expect(replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u3' }).rewindStatus.pending?.rewindId)
      .toBe(replaced.rewindStatus.pending?.rewindId)
    expect(() => replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u2' })).toThrow(/not been sent/)
    expect(restoreReplacedSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u2' })).toBeNull()
    expect(restoreReplacedSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u3' })?.rewindStatus).toEqual({ pending: null, markers: [] })
    expect(getMessages('legacy')).toEqual(original)

    // Permanent deletion of a replaced archive re-links earlier markers and cleans entries.
    const countEntries = (messageId: string) => (getDb().prepare(`
      SELECT COUNT(*) AS count FROM session_history_entries AS entry
      JOIN session_history_rollouts AS rollout ON rollout.rollout_id = entry.rollout_id
      WHERE rollout.session_id = 'legacy' AND entry.message_id = ?
    `).get(messageId) as { count: number }).count
    const firstId = replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'u3' }).rewindStatus.pending!.rewindId
    admitCanonicalUserTurn(newUser('legacy', 'v2'))
    const secondId = replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'v2' }).rewindStatus.pending!.rewindId
    admitCanonicalUserTurn(newUser('legacy', 'v3'))
    const current = getMessages('legacy')
    expect(() => deleteSessionHistoryRewindArchive({ sessionId: 'legacy', rewindId: 'missing' })).toThrow(/not found/)
    const deleted = deleteSessionHistoryRewindArchive({ sessionId: 'legacy', rewindId: secondId })
    expect(deleted.rewindStatus).toMatchObject({ pending: null, markers: [{ rewindId: firstId, userMessageId: 'u3', committedMessageId: 'v3' }] })
    expect(getMessages('legacy')).toEqual(current)
    expect(countEntries('v2')).toBe(0)
    expect(countEntries('u3')).toBeGreaterThan(0)
    expect(loadSessionHistoryRewindArchivePage({ sessionId: 'legacy', rewindId: firstId }).messagePage.messages.map((m) => m.id)).toEqual(['u3', 'a3'])
    const pendingId = replaceLatestSessionUserTurn({ sessionId: 'legacy', userMessageId: 'v3' }).rewindStatus.pending!.rewindId
    expect(() => deleteSessionHistoryRewindArchive({ sessionId: 'legacy', rewindId: pendingId })).toThrow(/Only a replaced version/)

    // Core turn retirement/restoration & steering-boundary revocations.
    const revocations: MainSessionRuntimeAuthorityRevocation[] = []
    const release = registerMainSessionRuntimeAuthorityRevoker((revocation) => { revocations.push(revocation) })
    try {
      const coreInitial = await seedCore('core-replace')
      replaceLatestSessionUserTurn({ sessionId: 'core-replace', userMessageId: 'u2' })
      expect(revocations.at(-1)).toMatchObject({ reason: 'history_rewound', archivedTurnIds: ['turn-2'] })
      restoreReplacedSessionUserTurn({ sessionId: 'core-replace', userMessageId: 'u2' })
      expect(revocations.at(-1)).toMatchObject({ reason: 'history_rewound', archivedTurnIds: [] })
      expect((await new HbsHarnessStorage({ resolveDatabase: getDb }).load('core-replace'))?.turns).toEqual(coreInitial.turns)

      const steeredId = 'steered-core'
      createSession({
        id: steeredId,
        title: 'Steered Core',
        createdAt: 1,
        updatedAt: 1,
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'core_v1',
      })
      await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
        schemaVersion: 1,
        id: steeredId,
        revision: 0,
        createdAt: 1,
        updatedAt: 7,
        modelId: 'model',
        messages: [
          { id: 'u1', role: 'user', content: [text('initial request')], createdAt: 1 },
          { id: 'pre-call', role: 'assistant', content: [], createdAt: 2, toolCalls: [{ id: 'call-pre', name: 'lookup', arguments: {}, argumentsJson: '{}' }] },
          { id: 'pre-res', role: 'tool', content: [text('ok')], createdAt: 3, toolResult: { callId: 'call-pre', toolName: 'lookup', status: 'completed', isError: false } },
          { id: 'steer-u2', role: 'user', content: [text('steer direction')], createdAt: 4 },
          { id: 'post-call', role: 'assistant', content: [], createdAt: 5, toolCalls: [{ id: 'call-post', name: 'spawn_agent_task', arguments: {}, argumentsJson: '{}' }] },
          { id: 'post-res', role: 'tool', content: [text('spawned')], createdAt: 6, toolResult: { callId: 'call-post', toolName: 'spawn_agent_task', status: 'completed', isError: false } },
          { id: 'a1', role: 'assistant', content: [text('final answer')], createdAt: 7 },
        ],
        turns: [{
          id: 'turn-steered',
          status: 'completed',
          startedAt: 1,
          completedAt: 7,
          inputMessageId: 'u1',
          assistantMessageId: 'a1',
          steeringMessageIds: ['steer-u2'],
          outputMessageIds: ['pre-call', 'pre-res', 'post-call', 'post-res', 'a1'],
        }],
        contextCheckpoints: [],
      }, null)

      replaceLatestSessionUserTurn({ sessionId: steeredId, userMessageId: 'steer-u2' })
      expect(revocations.at(-1)).toMatchObject({
        reason: 'history_rewound',
        archivedTurnIds: [],
        archivedMessageIds: ['steer-u2', 'post-call', 'post-res', 'a1'],
        archivedToolCallIds: ['call-post'],
      })
    } finally {
      release()
    }
  })
})

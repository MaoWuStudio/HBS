// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  bumpSessionHistoryRevision,
  clearMessages,
  closeDatabase,
  createSession,
  createSessionBranchThrough,
  editSessionUserMessageAndTruncate,
  ensureSessionExists,
  getDb,
  getSessionById,
  getSessionMetadata,
  patchMainSessionMetadataFields,
  terminalizeInterruptedAssistantTurn,
  truncateSessionMessagesFrom,
  updateSessionMeta,
} from './app-database'
import { commitCanonicalAssistantTurnTerminal } from './canonical-assistant-turn-commit'
import { admitCanonicalUserTurn } from './canonical-user-turn-admission'
import { CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE } from './context-compaction-schema'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  claimHarnessSessionTranscriptOwnerInDatabase,
  decodeHarnessSessionTranscriptOwner,
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  resolveHarnessSessionTranscriptOwnerInDatabase,
  type HarnessSessionTranscriptOwner,
} from './harness-session-transcript-owner'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
  isHbsHarnessCoreSessionProfile,
  withHbsHarnessCoreSessionProfileSeed,
  type HbsHarnessCoreSessionProfileSeed,
} from './hbs-harness-core-session-profile'
import {
  ensureHbsHarnessCoreStorageSchema,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
} from './hbs-harness-storage-schema'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import { commitRuntimeCapabilitySystemDiagnostic } from './runtime-capability-system-diagnostic-commit'
import {
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
} from './session-history-lineage-schema'
import {
  MAIN_PROTECTED_SESSION_METADATA_KEYS,
  patchMainSessionMetadataFieldsInDatabase,
} from './session-metadata-write'
import { createMainOwnedSession } from '../main-owned-session-service'
import { patchMainOwnedSessionState } from '../main-owned-session-state-service'

const SESSION_ID = 'owner-session'

function encodedOwner(owner: HarnessSessionTranscriptOwner): Record<string, unknown> {
  return {
    [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: {
      schemaVersion: 1,
      owner,
    },
  }
}

function cyclicMetadata(): Record<string, unknown> {
  const metadata: Record<string, unknown> = {}
  metadata.self = metadata
  return metadata
}

describe('Harness session transcript owner boundary', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-transcript-owner-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function createOwnerSession(owner?: HarnessSessionTranscriptOwner): void {
    createSession({
      id: SESSION_ID,
      title: 'Owner test',
      createdAt: 1,
      updatedAt: 1,
      ...(owner ? { harnessSessionTranscriptOwnerSeed: owner } : {}),
    })
  }

  function transcriptSnapshot() {
    const database = getDb()
    return {
      sessions: database.prepare(`
        SELECT id, message_count AS messageCount, metadata
        FROM sessions
        ORDER BY id ASC
      `).all(),
      messages: database.prepare(`
        SELECT id, session_id AS sessionId, role, content, history_sequence AS historySequence,
               is_complete AS isComplete, metadata
        FROM messages
        ORDER BY session_id ASC, history_sequence ASC, id ASC
      `).all(),
      historyState: database.prepare(`
        SELECT session_id AS sessionId, revision, next_sequence AS nextSequence
        FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        ORDER BY session_id ASC
      `).all(),
      heads: database.prepare(`SELECT * FROM ${SESSION_HISTORY_HEADS_TABLE} ORDER BY session_id ASC`).all(),
      rollouts: database.prepare(`SELECT * FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} ORDER BY session_id ASC, rollout_id ASC`).all(),
      entries: database.prepare(`SELECT * FROM ${SESSION_HISTORY_ENTRIES_TABLE} ORDER BY rollout_id ASC, entry_ordinal ASC`).all(),
    }
  }

  it.each([
    ['missing metadata', undefined, 'legacy'],
    ['null metadata', null, 'legacy'],
    ['missing owner key', { rendererOwned: true }, 'legacy'],
    ['explicit unassigned v1', encodedOwner('unassigned_v1'), 'unassigned_v1'],
    ['explicit legacy', encodedOwner('legacy'), 'legacy'],
    ['explicit Core v1', encodedOwner('core_v1'), 'core_v1'],
  ] as const)('decodes %s strictly', (_label, metadata, expected) => {
    expect(decodeHarnessSessionTranscriptOwner(metadata)).toBe(expected)
  })

  it.each([
    ['null record', { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: null }],
    ['array record', { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: [] }],
    ['wrong schema', { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 2, owner: 'legacy' } }],
    ['unknown owner', { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'renderer' } }],
    ['extra field', { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'legacy', forged: true } }],
  ] as const)('rejects malformed present owner metadata: %s', (_label, metadata) => {
    expect(() => decodeHarnessSessionTranscriptOwner(metadata))
      .toThrow('harness_session_transcript_owner_metadata_invalid')
  })

  it('resolves an absent owner as legacy and observes cross-connection changes, rollbacks, and Core-row mismatches', () => {
    createOwnerSession()
    const database = getDb()
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('legacy')
    expect(getSessionMetadata(SESSION_ID)).toBeNull()

    const other = new Database(database.name)
    try {
      other.prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
        .run(JSON.stringify({ ...encodedOwner('core_v1'), retained: '完整元数据'.repeat(12_000) }), SESSION_ID)
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('core_v1')
      expect(() => database.transaction(() => {
        database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
          .run(JSON.stringify(encodedOwner('legacy')), SESSION_ID)
        expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('legacy')
        throw new Error('rollback')
      }).immediate()).toThrow('rollback')
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('core_v1')

      ensureHbsHarnessCoreStorageSchema(database)
      database.prepare(`INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
        (session_id, revision, created_at, updated_at) VALUES (?, 0, 1, 1)`).run(SESSION_ID)
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('core_v1')

      database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
        .run(JSON.stringify({ rendererOwned: true }), SESSION_ID)
      expect(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID))
        .toThrow('harness_session_transcript_owner_core_rows_mismatch:legacy')
      database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
        .run(JSON.stringify(encodedOwner('legacy')), SESSION_ID)
      expect(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID))
        .toThrow('harness_session_transcript_owner_core_rows_mismatch:legacy')

      database.prepare(`DELETE FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?`).run(SESSION_ID)
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('legacy')

      other.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run('{broken', SESSION_ID)
      expect(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID))
        .toThrow('harness_session_transcript_owner_metadata_invalid')

      database.prepare('DELETE FROM sessions WHERE id = ?').run(SESSION_ID)
      expect(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID))
        .toThrow('harness_session_transcript_owner_session_missing')
    } finally {
      other.close()
    }
  })

  it('claims only an explicit empty unassigned session inside a transaction and rolls back on failure', () => {
    createSession({
      id: SESSION_ID,
      title: 'Unassigned',
      createdAt: 1,
      updatedAt: 1,
      metadata: { preserved: true },
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const database = getDb()

    expect(() => claimHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID, 'legacy'))
      .toThrow('harness_session_transcript_owner_claim_requires_transaction')

    expect(() => database.transaction(() => {
      claimHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID, 'core_v1')
      throw new Error('later_write_failed')
    }).immediate()).toThrow('later_write_failed')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('unassigned_v1')
    expect(() => assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, SESSION_ID)).not.toThrow()

    expect(() => database.transaction(() => {
      claimHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID, 'legacy')
    }).immediate()).not.toThrow()
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe('legacy')
    expect(getSessionMetadata(SESSION_ID)).toMatchObject({ preserved: true })
    expect(() => database.transaction(() => {
      claimHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID, 'core_v1')
    }).immediate()).toThrow('harness_session_transcript_owner_claim_unavailable:core_v1:legacy')

    createSession({ id: 'implicit-legacy', title: 'Implicit', createdAt: 1, updatedAt: 1 })
    expect(() => database.transaction(() => {
      claimHarnessSessionTranscriptOwnerInDatabase(database, 'implicit-legacy', 'core_v1')
    }).immediate()).toThrow('harness_session_transcript_owner_claim_unavailable:core_v1:legacy')
    expect(getSessionMetadata('implicit-legacy')).toBeNull()

    createSession({
      id: 'polluted-unassigned',
      title: 'Polluted',
      createdAt: 1,
      updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    database.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete)
      VALUES ('pollution', 'polluted-unassigned', 'user', 'unexpected', 1, 1, 1)
    `).run()
    expect(() => database.transaction(() => {
      claimHarnessSessionTranscriptOwnerInDatabase(database, 'polluted-unassigned', 'legacy')
    }).immediate()).toThrow('harness_session_unassigned_transcript_not_empty')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, 'polluted-unassigned')).toBe('unassigned_v1')
  })

  it('applies a Main-only owner seed on create/ensure and never changes an existing owner', () => {
    createSession({
      id: SESSION_ID,
      title: 'Core owner',
      createdAt: 1,
      updatedAt: 1,
      metadata: encodedOwner('legacy'),
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), SESSION_ID)).toBe('core_v1')

    createSession({
      id: SESSION_ID,
      title: 'Cannot overwrite',
      createdAt: 1,
      updatedAt: 2,
      metadata: encodedOwner('legacy'),
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })
    ensureSessionExists({
      id: SESSION_ID,
      metadata: encodedOwner('legacy'),
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })
    updateSessionMeta(SESSION_ID, { metadata: encodedOwner('legacy') })
    updateSessionMeta(SESSION_ID, { metadata: null })

    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), SESSION_ID)).toBe('core_v1')
    expect(getSessionMetadata(SESSION_ID)).toMatchObject(encodedOwner('core_v1'))

    ensureSessionExists({
      id: 'ensured-core-owner',
      title: 'Ensured Core owner',
      createdAt: 3,
      updatedAt: 3,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'ensured-core-owner')).toBe('core_v1')
  })

  it('fails owner-seeded create and ensure closed when metadata cannot be serialized while keeping legacy tolerant', () => {
    expect(() => createSession({
      id: 'bigint-owner-seed',
      title: 'BigInt owner seed',
      createdAt: 1,
      updatedAt: 1,
      metadata: { notJson: 1n },
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')
    expect(getSessionById('bigint-owner-seed')).toBeNull()

    expect(() => ensureSessionExists({
      id: 'cyclic-owner-seed',
      title: 'Cyclic owner seed',
      metadata: cyclicMetadata(),
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')
    expect(getSessionById('cyclic-owner-seed')).toBeNull()

    createOwnerSession('core_v1')
    const before = getSessionMetadata(SESSION_ID)
    expect(() => createSession({
      id: SESSION_ID,
      title: 'Cannot downgrade through BigInt',
      createdAt: 1,
      updatedAt: 2,
      metadata: { notJson: 1n },
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')
    expect(() => ensureSessionExists({
      id: SESSION_ID,
      metadata: cyclicMetadata(),
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')
    expect(getSessionMetadata(SESSION_ID)).toEqual(before)

    expect(() => createSession({
      id: 'legacy-tolerant-metadata',
      title: 'Legacy tolerant metadata',
      createdAt: 1,
      updatedAt: 1,
      metadata: { notJson: 1n },
    })).not.toThrow()
    expect(getSessionMetadata('legacy-tolerant-metadata')).toBeNull()
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'legacy-tolerant-metadata')).toBe('legacy')
  })

  it.each([
    ['core BigInt', 'core_v1', { notJson: 1n }],
    ['unassigned cycle', 'unassigned_v1', cyclicMetadata()],
  ] as const)('rejects %s metadata updates and existing-session creates atomically', (_label, owner, metadata) => {
    createSession({
      id: SESSION_ID,
      title: 'Original title',
      createdAt: 1,
      updatedAt: 1,
      metadata: { preserved: true },
      harnessSessionTranscriptOwnerSeed: owner,
    })
    const database = getDb()
    const readRow = () => database.prepare(`
      SELECT title, updated_at AS updatedAt, message_count AS messageCount, metadata
      FROM sessions WHERE id = ?
    `).get(SESSION_ID)
    const before = readRow()

    expect(() => updateSessionMeta(SESSION_ID, {
      updatedAt: 99,
      messageCount: 7,
      metadata,
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')
    expect(() => createSession({
      id: SESSION_ID,
      title: 'Must not replace title',
      createdAt: 1,
      updatedAt: 99,
      metadata,
    })).toThrow('harness_session_transcript_owner_metadata_serialize_failed')

    expect(readRow()).toEqual(before)
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, SESSION_ID)).toBe(owner)
  })

  it('rejects generic message-count writes and malformed stored owner metadata before CRUD mutates any field', () => {
    createOwnerSession('unassigned_v1')
    expect(() => updateSessionMeta(SESSION_ID, { messageCount: 1 }))
      .toThrow('harness_session_unassigned_transcript_not_empty')
    expect(getSessionById(SESSION_ID)?.messageCount).toBe(0)

    createSession({
      id: 'core-count-owner',
      title: 'Core count owner',
      createdAt: 1,
      updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    expect(() => updateSessionMeta('core-count-owner', { messageCount: 1 }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(getSessionById('core-count-owner')?.messageCount).toBe(0)

    const database = getDb()
    database.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete)
      VALUES ('hidden-pollution', ?, 'user', 'polluted', 1, 1, 1)
    `).run(SESSION_ID)
    expect(() => updateSessionMeta(SESSION_ID, { messageCount: 0 }))
      .toThrow('harness_session_unassigned_transcript_not_empty')
    expect(() => createSession({
      id: SESSION_ID,
      title: 'Must not rename polluted unassigned',
      createdAt: 1,
      updatedAt: 2,
    })).toThrow('harness_session_unassigned_transcript_not_empty')
    expect(getSessionById(SESSION_ID)?.title).toBe('Owner test')

    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
      .run('{"harnessSessionTranscriptOwnerV1":', 'core-count-owner')
    const readCore = () => database.prepare(`
      SELECT title, updated_at AS updatedAt, message_count AS messageCount, metadata
      FROM sessions WHERE id = ?
    `).get('core-count-owner')
    const before = readCore()

    expect(() => updateSessionMeta('core-count-owner', {
      updatedAt: 88,
      messageCount: 9,
      metadata: { rendererOwned: true },
    })).toThrow('harness_session_transcript_owner_metadata_invalid')
    expect(() => createSession({
      id: 'core-count-owner',
      title: 'Must not replace title',
      createdAt: 1,
      updatedAt: 77,
      metadata: { rendererOwned: true },
    })).toThrow('harness_session_transcript_owner_metadata_invalid')
    expect(readCore()).toEqual(before)
  })

  it('seeds new branch sessions with an explicit legacy owner record', () => {
    createOwnerSession()
    appendLegacySessionHistoryForTest(SESSION_ID, [{
      id: 'user-branch-source',
      sessionId: SESSION_ID,
      role: 'user',
      content: 'branch source',
      timestamp: 1,
      isComplete: true,
    }])

    createSessionBranchThrough({
      sourceSessionId: SESSION_ID,
      targetSession: {
        id: 'explicit-legacy-branch',
        title: 'Explicit legacy branch',
        createdAt: 2,
        updatedAt: 2,
      },
      throughMessageId: 'user-branch-source',
      timestamp: 2,
    })

    expect(getSessionMetadata('explicit-legacy-branch')).toMatchObject(encodedOwner('legacy'))
  })

  it.each([
    ['canonical user admission', () => admitCanonicalUserTurn({
      sessionId: SESSION_ID,
      messageId: 'user-1',
      displayContent: 'hello',
      modelContent: 'hello',
      attachments: [],
    })],
    ['canonical assistant terminal', () => commitCanonicalAssistantTurnTerminal({
      sessionId: SESSION_ID,
      assistantMessageId: 'assistant-1',
      settlement: 'normal',
      content: 'hello',
      timestamp: 2,
    })],
    ['runtime capability diagnostic', () => commitRuntimeCapabilitySystemDiagnostic({
      sessionId: SESSION_ID,
      message: {
        id: 'diagnostic-1',
        role: 'system',
        content: 'diagnostic',
        timestamp: 2,
        isComplete: true,
        meta: {},
      } as Parameters<typeof commitRuntimeCapabilitySystemDiagnostic>[0]['message'],
    })],
    ['interrupted assistant terminalization', () => terminalizeInterruptedAssistantTurn({
      sessionId: SESSION_ID,
      assistantMessageId: 'assistant-open',
      content: 'partial',
      timestamp: 2,
    })],
    ['edit and truncate', () => editSessionUserMessageAndTruncate({
      sessionId: SESSION_ID,
      messageId: 'user-1',
      content: 'edited',
    })],
    ['truncate', () => truncateSessionMessagesFrom({
      sessionId: SESSION_ID,
      messageId: 'assistant-1',
    })],
    ['clear', () => clearMessages(SESSION_ID)],
    ['branch source', () => createSessionBranchThrough({
      sourceSessionId: SESSION_ID,
      targetSession: { id: 'branch-target', title: 'Branch', createdAt: 2, updatedAt: 2 },
      throughMessageId: 'assistant-1',
    })],
    ['history revision backstop', () => getDb().transaction(() => {
      bumpSessionHistoryRevision(getDb(), SESSION_ID)
    })()],
  ] as const)('blocks %s without mutating transcript state on a Core-owned session', (_label, attempt) => {
    createOwnerSession('core_v1')
    const before = transcriptSnapshot()

    expect(attempt).toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(transcriptSnapshot()).toEqual(before)
  })
})

describe('HBS Harness Core session profile database seed', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-profile-db-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('rejects prototype-inherited profiles and unknown seed values', () => {
    const inherited = Object.create({
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
    }) as Record<string, unknown>
    expect(isHbsHarnessCoreSessionProfile(inherited)).toBe(false)
    expect(() => withHbsHarnessCoreSessionProfileSeed(
      {},
      'core_v2' as HbsHarnessCoreSessionProfileSeed,
    )).toThrow('hbs_harness_core_session_profile_seed_invalid')
  })

  it('seeds createSession and ensureSessionExists after stripping a forged caller profile', () => {
    const metadata = {
      rendererOwned: true,
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: 'forged',
    }
    createSession({
      id: 'created-core-session',
      title: 'Core session',
      createdAt: 1,
      updatedAt: 1,
      metadata,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })

    const stored = getSessionById('created-core-session')
    expect(stored?.metadata).toMatchObject({
      rendererOwned: true,
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
    })
    expect(isHbsHarnessCoreSessionProfile(stored?.metadata)).toBe(true)
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'created-core-session')).toBe('unassigned_v1')
    expect(metadata[HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]).toBe('forged')

    createSession({
      id: 'forged-only-session',
      title: 'Forged only',
      createdAt: 2,
      updatedAt: 2,
      metadata: {
        [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
      },
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    expect(isHbsHarnessCoreSessionProfile(getSessionById('forged-only-session')?.metadata)).toBe(false)

    ensureSessionExists({
      id: 'ensured-core-session',
      title: 'Ensured Core session',
      createdAt: 3,
      updatedAt: 3,
      metadata: null,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    expect(isHbsHarnessCoreSessionProfile(getSessionById('ensured-core-session')?.metadata)).toBe(true)
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'ensured-core-session')).toBe('unassigned_v1')
  })

  it('does not backfill existing legacy sessions and cannot delete an existing profile', () => {
    createSession({
      id: 'existing-legacy-session',
      title: 'Legacy',
      createdAt: 4,
      updatedAt: 4,
      metadata: { lineage: 'legacy' },
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })
    createSession({
      id: 'existing-legacy-session',
      title: 'Legacy updated',
      createdAt: 4,
      updatedAt: 5,
      metadata: { lineage: 'still-legacy' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    ensureSessionExists({
      id: 'existing-legacy-session',
      metadata: {
        [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
      },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })

    expect(isHbsHarnessCoreSessionProfile(getSessionById('existing-legacy-session')?.metadata)).toBe(false)
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'existing-legacy-session')).toBe('legacy')

    createSession({
      id: 'existing-core-profile-session',
      title: 'Profiled',
      createdAt: 6,
      updatedAt: 6,
      metadata: { rendererOwned: 'first' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    createSession({
      id: 'existing-core-profile-session',
      title: 'Profiled updated',
      createdAt: 6,
      updatedAt: 7,
      metadata: { rendererOwned: 'replacement-without-profile' },
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })

    const profiled = getSessionById('existing-core-profile-session')
    expect(profiled?.metadata).toMatchObject({
      rendererOwned: 'replacement-without-profile',
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
    })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'existing-core-profile-session')).toBe('unassigned_v1')
  })
})

describe('session metadata write elision and protected fields', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-metadata-write-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('reads and parses the authoritative large document once, protects the owner and returns a scalar receipt', () => {
    const id = 'patch-perf'
    const key = HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY
    const database = getDb()
    const marker = 'opaque-payload-'.repeat(80_000)
    const stored = { [key]: { schemaVersion: 1, owner: 'legacy' }, opaque: marker, future: { nested: [1, 2] } }
    database.prepare('INSERT INTO sessions(id,title,created_at,updated_at,metadata) VALUES(?,?,1,2,?)')
      .run(id, id, JSON.stringify(stored))
    const parse = vi.spyOn(JSON, 'parse')
    const prepare = vi.spyOn(database, 'prepare')
    try {
      const receipt = patchMainOwnedSessionState({ sessionId: id, patch: { set: { pinned: true } }, returnMetadata: false })
      expect(receipt).toEqual({ sessionId: id, updatedAt: 2, metadata: null })
      expect(parse.mock.calls.filter(([input]) => input.includes('opaque-payload-'))).toHaveLength(1)
      const sql = prepare.mock.calls.map(([query]) => query)
      expect(sql.filter(query => /SELECT metadata[\s,]/i.test(query))).toHaveLength(1)
      expect(sql.join(' ')).not.toMatch(/sqlite_schema|COUNT\(\*\)|AND metadata IS/i)
    } finally {
      parse.mockRestore()
      prepare.mockRestore()
    }
    for (const protectedKey of MAIN_PROTECTED_SESSION_METADATA_KEYS) {
      expect(() => patchMainOwnedSessionState({ sessionId: id, patch: { remove: [protectedKey] } })).toThrow('reserved_field')
    }
    patchMainSessionMetadataFieldsInDatabase(database, id, { set: { [key]: { schemaVersion: 1, owner: 'core_v1' } }, remove: [key] })
    const read = () => JSON.parse(database.prepare('SELECT metadata FROM sessions WHERE id=?').pluck().get(id) as string)
    expect(read()).toEqual({ ...stored, pinned: true })
    expect(() => patchMainSessionMetadataFieldsInDatabase(database, id, { set: { pinned: false } }, {
      assertCurrentMetadata() { database.prepare("UPDATE sessions SET metadata='{}' WHERE id=?").run(id) },
    })).toThrow('write_conflict')
    expect(read()).toEqual({ ...stored, pinned: true })
    expect(() => patchMainSessionMetadataFieldsInDatabase(database, id, { set: { pinned: true } }, {
      assertCurrentMetadata() { database.prepare("UPDATE sessions SET metadata='{}' WHERE id=?").run(id) },
    })).toThrow('write_conflict')
    expect(read()).toEqual({ ...stored, pinned: true })
    const replace = vi.spyOn(database, 'prepare')
    try {
      updateSessionMeta(id, { metadata: { ...stored, [key]: { schemaVersion: 1, owner: 'core_v1' }, pinned: true } })
      expect(replace.mock.calls.filter(([query]) => /SELECT metadata FROM sessions/i.test(query))).toHaveLength(1)
      expect(read()).toEqual({ ...stored, pinned: true })
    } finally {
      replace.mockRestore()
    }
    database.prepare("UPDATE sessions SET metadata='{broken' WHERE id=?").run(id)
    expect(() => patchMainOwnedSessionState({ sessionId: id, patch: { set: { pinned: false } } })).toThrow()
    expect(database.prepare('SELECT metadata FROM sessions WHERE id=?').pluck().get(id)).toBe('{broken')
  })

  it('does not issue an UPDATE when metadata and timestamp are unchanged', () => {
    const session = createMainOwnedSession({
      title: 'Metadata no-op',
      provisional: false,
      initialMetadata: { stable: { value: 1 } },
    }, {
      now: () => 100,
      randomUuid: () => 'metadata-no-op-session',
    })
    const database = getDb()
    database.exec(`
      CREATE TEMP TABLE session_metadata_update_audit (value INTEGER NOT NULL);
      CREATE TEMP TRIGGER session_metadata_update_audit_trigger
      AFTER UPDATE OF metadata, updated_at ON sessions
      BEGIN
        INSERT INTO session_metadata_update_audit (value) VALUES (1);
      END;
    `)

    const unchanged = patchMainSessionMetadataFields(session.id, {
      set: { stable: { value: 1 } },
      remove: ['alreadyMissing'],
      updatedAt: 100,
    })
    const countWrites = () => database.prepare(
      'SELECT COUNT(*) FROM session_metadata_update_audit',
    ).pluck().get() as number

    expect(unchanged).toMatchObject({
      updatedAt: 100,
      metadata: { stable: { value: 1 } },
    })
    expect(countWrites()).toBe(0)

    patchMainSessionMetadataFields(session.id, { set: { stable: { extra: 2, value: 1 } }, updatedAt: 101 })
    patchMainSessionMetadataFields(session.id, { set: { stable: { value: 1, extra: 2 } }, updatedAt: 101 })
    expect(countWrites()).toBe(1)

    patchMainSessionMetadataFields(session.id, { set: { stable: { value: 2 } }, updatedAt: 102 })
    expect(countWrites()).toBe(2)
  })
})

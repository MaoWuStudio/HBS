// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  createHarnessCore,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessModel,
  type HarnessSessionSnapshot,
  type HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'
import { readToolCallDisplayData } from '@shared/runtime/readback/toolCallDisplay'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getMessagesByIds,
  getSessionById,
  getSessionHistoryRevision,
  recoverInterruptedMessagesAfterHostRestart,
} from './app-database'
import {
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  ensureContextCompactionSessionSchema,
  initializeContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import { readCoreCheckpointReadProofStamp } from './core-checkpoint-read-proof'
import {
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  HarnessSessionTranscriptOwnerIntegrityError,
  stringifyHarnessTranscriptOwnerSeededMetadata,
} from './harness-session-transcript-owner'
import { createHbsHarnessCoreAssistantMetadata } from './hbs-harness-core-presentation'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'
import {
  readHbsHarnessCoreInterruptedContinuation,
  readHbsHarnessCoreSessionMessagePageInDatabase,
} from './hbs-harness-core-session-history-read'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './hbs-harness-core-session-profile'
import { recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart } from './hbs-harness-core-startup-recovery'
import {
  HbsHarnessStorage,
  HbsHarnessStorageSessionDecodeError,
} from './hbs-harness-storage'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import {
  getSessionHistoryLineageHead,
  initializeEmptySessionHistoryLineage,
  materializeSessionHistoryRollout,
} from './session-history-lineage'
import { ensureSessionHistoryLineageSchema } from './session-history-lineage-schema'
import { recoverInterruptedMessagesAfterHostRestartInDatabase } from './startup-interrupted-message-recovery'
import { createOptionalProviderTranscriptTable } from './test-support/optional-provider-transcript'
import { getMainSessionRuntimeAuthorityGeneration } from '../session-runtime-authority-lifecycle'
import { migrateSessionWebSearchPreferences } from '../session-web-search-preferences'

describe('legacy startup interrupted-message recovery and transcript-owner isolation', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-legacy-startup-recovery-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  function insertCheckpoint(segmentId: string, prefixEndSequence: number): void {
    getDb().prepare(`
      INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
        session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
        created_at, updated_at, checkpoint_kind, prefix_end_sequence,
        prefix_end_message_id, source_history_revision, projection_key
      ) VALUES ('session-1', ?, NULL, '{}', 2, 1, 1, 'history-replacement', ?, NULL, 0, 'test')
    `).run(segmentId, prefixEndSequence)
  }

  it('recovers interrupted legacy assistants once, clears provider transcripts, and leaves completed bytes untouched', () => {
    createSession({ id: 'session-1', title: 'History', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('session-1', [
      {
        id: 'm1',
        sessionId: 'session-1',
        role: 'user',
        content: 'user bytes stay exact',
        timestamp: 1,
        isComplete: true,
        segments: JSON.stringify([{ type: 'text', content: 'user segment' }]),
        attachments: JSON.stringify([{ id: 'image-1', name: 'image.png' }]),
        metadata: JSON.stringify({ custom: 'user' }),
      },
      {
        id: 'm2',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'partial assistant bytes stay exact',
        thinking: 'partial thinking stays exact',
        timestamp: 2,
        isComplete: false,
        segments: JSON.stringify([{ type: 'text', content: 'partial segment' }]),
        toolCalls: JSON.stringify([
          { id: 'pending', name: 'read', status: 'pending' },
          { id: 'running', name: 'write', status: 'running', result: 'partial result' },
          { id: 'done', name: 'list', status: 'completed', result: 'ok' },
        ]),
        attachments: JSON.stringify([{ id: 'image-2', name: 'partial.png' }]),
        metadata: JSON.stringify({ custom: 'assistant' }),
      },
      {
        id: 'm3',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'completed assistant bytes stay exact',
        timestamp: 3,
        isComplete: true,
        segments: JSON.stringify([{ type: 'text', content: 'completed segment' }]),
        toolCalls: JSON.stringify([{ id: 'complete', status: 'completed', result: 'done' }]),
        metadata: JSON.stringify({ custom: 'complete' }),
      },
      {
        id: 'm4',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'second partial assistant',
        timestamp: 4,
        isComplete: false,
        metadata: JSON.stringify({ custom: 'second-partial' }),
      },
    ])
    insertCheckpoint('before-interruption', 1)
    insertCheckpoint('at-first-interruption', 2)
    insertCheckpoint('after-interruption', 4)

    const database = getDb()
    database.prepare('UPDATE sessions SET message_count = ?, metadata = ? WHERE id = ?').run(
      999,
      JSON.stringify({
        rendererOwned: 'preserve',
        providerSessionState: { provider: 'claude', resumeToken: 'session-token' },
        providerRuntimeStateV1: { provider: 'claude', resumeToken: 'runtime-token' },
        runtimeTurnCheckpoint: { schemaVersion: 1, turnId: 'turn-running' },
      }),
      'session-1',
    )
    database.exec(`
      CREATE TABLE anthropic_messages_provider_transcripts (session_id TEXT NOT NULL, payload TEXT);
      CREATE TABLE openai_responses_provider_transcripts (session_id TEXT NOT NULL, payload TEXT);
    `)
    createOptionalProviderTranscriptTable(database)
    database.prepare(`
      INSERT INTO openai_compatible_provider_transcripts (
        session_id, provider, endpoint_fingerprint, model, profile, transcript_json, updated_at
      ) VALUES ('session-1', 'openai', 'endpoint', 'model', 'default', '{}', 1)
    `).run()
    database.prepare("INSERT INTO anthropic_messages_provider_transcripts VALUES ('session-1', '{}')").run()
    database.prepare("INSERT INTO openai_responses_provider_transcripts VALUES ('session-1', '{}')").run()

    const immutableRowsBefore = database.prepare("SELECT * FROM messages WHERE id IN ('m1', 'm3') ORDER BY id").all()
    const revisionBefore = getSessionHistoryRevision('session-1')
    const historyBefore = getSessionHistoryLineageHead(database, 'session-1')
    expect(historyBefore.endOrdinalExclusive).toBe(2)

    const results = recoverInterruptedMessagesAfterHostRestart()

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      sessionId: 'session-1',
      messageCount: 4,
      historyRevision: revisionBefore + 1,
      messagePage: { hasMore: false, firstHistorySequence: 1, lastHistorySequence: 4 },
    })
    expect(getSessionById('session-1')).toMatchObject({ messageCount: 4, metadata: { rendererOwned: 'preserve' } })
    expect(database.prepare(`SELECT segment_id FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = 'session-1'`).pluck().all())
      .toEqual(['before-interruption'])
    expect(database.prepare("SELECT * FROM messages WHERE id IN ('m1', 'm3') ORDER BY id").all()).toEqual(immutableRowsBefore)

    const recovered = getMessagesByIds('session-1', ['m2', 'm4'])
    expect(recovered[0]).toMatchObject({
      id: 'm2',
      content: 'partial assistant bytes stay exact',
      thinking: 'partial thinking stays exact',
      isComplete: 1,
      metadata: JSON.stringify({ custom: 'assistant', turnInterruption: { status: 'interrupted', reason: 'host_restart' } }),
    })
    expect(JSON.parse(recovered[0]?.toolCalls ?? '[]')).toEqual([
      { id: 'pending', name: 'read', status: 'failed', result: 'Tool execution was interrupted before completion.' },
      { id: 'running', name: 'write', status: 'failed', result: 'partial result' },
      { id: 'done', name: 'list', status: 'completed', result: 'ok' },
    ])
    expect(recovered[1]).toMatchObject({
      id: 'm4',
      content: 'second partial assistant',
      isComplete: 1,
      metadata: JSON.stringify({ custom: 'second-partial', turnInterruption: { status: 'interrupted', reason: 'host_restart' } }),
    })
    const historyAfter = getSessionHistoryLineageHead(database, 'session-1')
    expect(historyAfter).toMatchObject({ rolloutId: historyBefore.rolloutId, endOrdinalExclusive: historyBefore.endOrdinalExclusive + 2 })
    expect(materializeSessionHistoryRollout(database, { sessionId: 'session-1' }).map((item) => [item.id, item.content]))
      .toEqual(getMessages('session-1').map((item) => [item.id, item.content]))

    for (const table of [
      'openai_compatible_provider_transcripts',
      'anthropic_messages_provider_transcripts',
      'openai_responses_provider_transcripts',
    ]) {
      expect(database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE session_id = 'session-1'`).get()).toEqual({ count: 0 })
    }

    const rowsAfter = database.prepare('SELECT * FROM messages ORDER BY history_sequence').all()
    expect(recoverInterruptedMessagesAfterHostRestart()).toEqual([])
    expect(getSessionHistoryRevision('session-1')).toBe(revisionBefore + 1)
    expect(database.prepare('SELECT * FROM messages ORDER BY history_sequence').all()).toEqual(rowsAfter)
    expect(getSessionHistoryLineageHead(database, 'session-1')).toEqual(historyAfter)
  })

  it('restores canonical completed items before considering live overlays and skips Core/malformed owners', () => {
    createSession({ id: 'session-1', title: 'Canonical', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('session-1', [
      { id: 'u1', sessionId: 'session-1', role: 'user', content: 'canonical user', timestamp: 1, isComplete: true },
      { id: 'a1', sessionId: 'session-1', role: 'assistant', content: 'canonical assistant', timestamp: 2, isComplete: true },
    ])
    const database = getDb()
    const headBefore = getSessionHistoryLineageHead(database, 'session-1')
    const revisionBefore = getSessionHistoryRevision('session-1')

    database.prepare("UPDATE messages SET content = 'corrupted partial', is_complete = 0 WHERE session_id = 'session-1' AND id = 'u1'").run()
    database.prepare("DELETE FROM messages WHERE session_id = 'session-1' AND id = 'a1'").run()
    database.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete)
      VALUES ('projection-impostor', 'session-1', 'assistant', 'not canonical', 2, 2, 0)
    `).run()

    createSession({ id: 'core-session', title: 'Core', createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    createSession({ id: 'malformed-owner', title: 'Malformed', createdAt: 1, updatedAt: 1 })
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'forged' } }),
      'malformed-owner',
    )
    database.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete)
      VALUES ('assistant-core', 'core-session', 'assistant', 'partial', 2, 1, 0),
             ('assistant-malformed', 'malformed-owner', 'assistant', 'partial', 2, 1, 0)
    `).run()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    expect(recoverInterruptedMessagesAfterHostRestart()).toEqual([])
    expect(getSessionHistoryRevision('session-1')).toBe(revisionBefore)
    expect(getSessionHistoryLineageHead(database, 'session-1')).toEqual(headBefore)
    expect(getMessages('session-1').map((item) => [item.id, item.content, Boolean(item.isComplete)])).toEqual([
      ['u1', 'canonical user', true],
      ['a1', 'canonical assistant', true],
    ])
    expect(database.prepare("SELECT is_complete FROM messages WHERE session_id = 'core-session'").pluck().get()).toBe(0)
    expect(database.prepare("SELECT is_complete FROM messages WHERE session_id = 'malformed-owner'").pluck().get()).toBe(0)
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('malformed-owner'),
      expect.any(HarnessSessionTranscriptOwnerIntegrityError),
    )
  })

  it('skips empty unassigned sessions and preserves orphans and polluted unassigned sessions while recovering healthy history', () => {
    const database = new Database(':memory:')
    try {
      database.pragma('foreign_keys = ON')
      database.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0, metadata TEXT
        );
        CREATE TABLE messages (
          id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL, content TEXT NOT NULL, timestamp INTEGER NOT NULL,
          history_sequence INTEGER NOT NULL, is_complete INTEGER NOT NULL,
          tool_calls TEXT, metadata TEXT,
          PRIMARY KEY (session_id, id), UNIQUE (session_id, history_sequence)
        );
      `)
      ensureContextCompactionSessionSchema(database)
      ensureSessionHistoryLineageSchema(database)

      const insertUnassigned = (sessionId: string) => {
        database.prepare('INSERT INTO sessions (id, title, created_at, updated_at, metadata) VALUES (?, ?, 1, 1, ?)')
          .run(sessionId, sessionId, stringifyHarnessTranscriptOwnerSeededMetadata({}, 'unassigned_v1'))
        initializeContextCompactionSessionHistoryState(database, sessionId)
        initializeEmptySessionHistoryLineage(database, { sessionId, now: 1 })
      }
      const makePorts = () => ({
        messageSelectColumns: 'id, history_sequence AS historySequence, tool_calls AS toolCalls, metadata',
        synchronizeCompletedProjection: vi.fn(),
        clearDurableProviderHistoryAuthority: vi.fn(),
        bumpSessionHistoryRevision: vi.fn(),
        updateSessionMessageCount: vi.fn(() => 0),
        recordCompletedMessage: vi.fn(),
        buildSessionHistoryMutationResult: vi.fn(() => ({ status: 'recovered' as const })),
      })

      insertUnassigned('unassigned-empty')
      const emptyPorts = makePorts()
      expect(recoverInterruptedMessagesAfterHostRestartInDatabase(database, emptyPorts)).toEqual([])
      expect(emptyPorts.synchronizeCompletedProjection).not.toHaveBeenCalled()

      insertUnassigned('unassigned-polluted')
      database.prepare("INSERT INTO sessions (id, title, created_at, updated_at, metadata) VALUES ('z-healthy', 'Healthy', 1, 1, NULL)").run()
      initializeContextCompactionSessionHistoryState(database, 'z-healthy')
      initializeEmptySessionHistoryLineage(database, { sessionId: 'z-healthy', now: 1 })
      database.prepare(`
        INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete, tool_calls, metadata)
        VALUES ('assistant-open', 'unassigned-polluted', 'assistant', '', 2, 1, 0, NULL, NULL),
               ('assistant-healthy', 'z-healthy', 'assistant', '', 2, 1, 0, NULL, NULL)
      `).run()
      database.pragma('foreign_keys = OFF')
      database.prepare(`
        INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete, tool_calls, metadata)
        VALUES ('assistant-orphan', 'a-orphan', 'assistant', 'original', 2, 1, 0, NULL, 'unreadable')
      `).run()
      database.pragma('foreign_keys = ON')

      const ports = makePorts()
      const generation = getMainSessionRuntimeAuthorityGeneration('unassigned-polluted')
      expect(recoverInterruptedMessagesAfterHostRestartInDatabase(database, ports)).toEqual([{ status: 'recovered' }])
      expect(ports.synchronizeCompletedProjection.mock.calls).toEqual([[database, 'z-healthy']])
      expect(ports.clearDurableProviderHistoryAuthority.mock.calls).toEqual([[database, 'z-healthy']])
      expect(ports.buildSessionHistoryMutationResult).toHaveBeenCalledOnce()
      expect(getMainSessionRuntimeAuthorityGeneration('unassigned-polluted')).toBe(generation)
      expect(database.prepare("SELECT is_complete AS isComplete FROM messages WHERE session_id = 'unassigned-polluted'").get())
        .toEqual({ isComplete: 0 })
      expect(database.prepare('SELECT content, is_complete, metadata FROM messages WHERE session_id = ?').get('a-orphan'))
        .toEqual({ content: 'original', is_complete: 0, metadata: 'unreadable' })
      expect(database.prepare('SELECT is_complete FROM messages WHERE session_id = ?').get('z-healthy'))
        .toEqual({ is_complete: 1 })
    } finally {
      database.close()
    }
  })
})

describe('HBS Harness Core startup recovery', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-startup-recovery-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  async function collect(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
    const values: HarnessEvent[] = []
    for await (const event of events) values.push(event)
    return values
  }

  async function seedRunningSession(storage: HbsHarnessStorage, sessionId: string, createdAt: number) {
    const userMessageId = `user-${sessionId}`
    const assistantMessageId = `assistant-${sessionId}`
    createSession({
      id: sessionId,
      title: sessionId,
      createdAt,
      updatedAt: createdAt,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    await storage.save({
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt,
      updatedAt: createdAt,
      messages: [{ id: userMessageId, role: 'user', content: [{ type: 'text', text: sessionId }], createdAt }],
      turns: [{
        id: `turn-${sessionId}`,
        status: 'running',
        startedAt: createdAt,
        inputMessageId: userMessageId,
        assistantMessageId,
        assistantMetadata: createHbsHarnessCoreAssistantMetadata({ requestId: `request-${sessionId}`, userMessageId }),
        outputMessageIds: [],
        runtimeId: `runtime-${sessionId}`,
      }],
      contextCheckpoints: [],
    }, null)
    return { userMessageId }
  }

  it('recovers an old runtime turn through narrow running-turn discovery before the next Core runtime sends', async () => {
    createSession({
      id: 'restart-core-session',
      title: '新对话',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const user: HarnessMessage = { id: 'user-before-restart', role: 'user', content: [{ type: 'text', text: 'hello before restart' }], createdAt: 10 }
    const runningTurn: HarnessTurnSnapshot = {
      id: 'turn-before-restart',
      status: 'running',
      startedAt: 10,
      inputMessageId: user.id,
      assistantMessageId: 'assistant-before-restart',
      assistantMetadata: createHbsHarnessCoreAssistantMetadata({ requestId: 'request-before-restart', userMessageId: user.id }),
      outputMessageIds: [],
      runtimeId: 'dead-runtime',
    }
    await storage.save({
      schemaVersion: 1,
      id: 'restart-core-session',
      revision: 0,
      createdAt: 10,
      updatedAt: 10,
      messages: [user],
      turns: [runningTurn],
      contextCheckpoints: [],
    }, null)

    const fullList = vi.spyOn(HbsHarnessStorage.prototype, 'list').mockRejectedValue(new Error('full Core session list must not be read'))
    const load = vi.spyOn(HbsHarnessStorage.prototype, 'load')

    const recoveries = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
    expect(fullList).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledExactlyOnceWith('restart-core-session')
    expect(recoveries).toHaveLength(1)
    expect(recoveries[0]?.messagePage.messages.at(-1)).toMatchObject({ id: 'assistant-before-restart', role: 'assistant', isComplete: 1 })
    expect(JSON.parse(recoveries[0]?.messagePage.messages.at(-1)?.metadata ?? '{}')).toMatchObject({
      turnError: { source: 'bridge', code: 'interrupted_turn_recovered' },
    })

    const model: HarnessModel = {
      async *stream() {
        yield { type: 'text_delta', delta: 'after restart' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const restartedRuntime = createHarnessCore({ model, storage })
    const events = await collect(restartedRuntime.runTurn({
      sessionId: 'restart-core-session',
      turnId: 'turn-after-restart',
      inputMessageId: 'user-after-restart',
      assistantMessageId: 'assistant-after-restart',
      message: [{ type: 'text', text: 'continue' }],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', turnId: 'turn-after-restart' })
    expect((await storage.load('restart-core-session'))?.turns.map((turn) => turn.status)).toEqual(['failed', 'completed'])
  })

  it.each(['running', 'failed'] as const)('keeps the continue action for a tool-only %s turn', async status => {
    const id = 'restart-after-tool'
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    createSession({
      id,
      title: id,
      createdAt: 1,
      updatedAt: 3,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const messages: HarnessMessage[] = [
      { id: 'input', role: 'user', content: [{ type: 'text', text: 'Update file' }], createdAt: 1 },
      { id: 'tool-call', role: 'assistant', content: [], createdAt: 2, toolCalls: [{ id: 'call', name: 'edit', arguments: {}, argumentsJson: '{}' }] },
      { id: 'tool-receipt', role: 'tool', content: [{ type: 'text', text: 'File updated' }], createdAt: 3, toolResult: { callId: 'call', toolName: 'edit', status: 'completed', isError: false } },
    ]
    await storage.save({
      schemaVersion: 1,
      id,
      revision: 0,
      createdAt: 1,
      updatedAt: 3,
      messages,
      contextCheckpoints: [],
      turns: [{
        id: 'turn',
        status,
        startedAt: 1,
        inputMessageId: 'input',
        assistantMessageId: 'reserved-answer',
        outputMessageIds: ['tool-call', 'tool-receipt'],
        ...(status === 'failed'
          ? { completedAt: 3, error: { code: 'interrupted_turn_recovered', message: 'Process stopped.' } }
          : { runtimeId: 'previous-process' }),
      }],
    }, null)
    await closeDatabase()
    expect(await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()).toHaveLength(status === 'running' ? 1 : 0)
    const target = status === 'running' ? 'reserved-answer' : 'tool-call'
    const database = getDb()
    const page = database.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId: id }))()
    expect(page.messages.at(-1)?.id).toBe(target)
    expect(JSON.parse(page.messages.at(-1)?.metadata ?? '{}')).toMatchObject({
      turnError: { code: 'interrupted_turn_recovered' },
      hasCompletedToolSteps: true,
    })
    expect(readHbsHarnessCoreInterruptedContinuation(id, target)).toEqual({
      turnId: 'turn',
      userMessageId: 'input',
      content: 'Update file',
      hasCompletedToolSteps: true,
    })
    expect((await storage.load(id))?.messages.filter(message => message.role === 'tool')).toEqual([messages[2]])
  })

  it('retains an unknown interrupted tool result in the ordinary history projection', async () => {
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const { userMessageId } = await seedRunningSession(storage, 'unknown-tool', 5)
    const snapshot = (await storage.load('unknown-tool'))!
    const turn = snapshot.turns.at(-1)!
    const assistant: HarnessMessage = {
      id: 'early-tool',
      role: 'assistant',
      content: [],
      createdAt: 6,
      toolCalls: [{ id: 'call', name: 'edit', arguments: {}, argumentsJson: '{}' }],
    }
    await storage.save({
      ...snapshot,
      revision: snapshot.revision + 1,
      updatedAt: 6,
      messages: [...snapshot.messages, assistant],
      turns: [{ ...turn, outputMessageIds: [assistant.id] }],
    }, snapshot.revision)
    const [recovered] = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
    const [call] = JSON.parse(recovered?.messagePage.messages.find(row => row.id === assistant.id)?.toolCalls ?? '[]')
    expect(readToolCallDisplayData(call?.displayJson)?.settlement).toBe('indeterminate')
    expect(readHbsHarnessCoreInterruptedContinuation('unknown-tool', turn.assistantMessageId!)).toMatchObject({ userMessageId })
  })

  it.each([
    {
      label: 'message metadata JSON',
      apply: (db: ReturnType<typeof getDb>, sid: string, uid: string) =>
        db.prepare("UPDATE messages SET metadata = '{not-json' WHERE session_id = ? AND id = ?").run(sid, uid),
    },
    {
      label: 'session owner metadata',
      apply: (db: ReturnType<typeof getDb>, sid: string) =>
        db.prepare("UPDATE sessions SET metadata = '{not-json' WHERE id = ?").run(sid),
    },
    {
      label: 'history lineage payload',
      apply: (db: ReturnType<typeof getDb>, sid: string) =>
        db.prepare(`UPDATE session_history_entries SET payload_json = '{not-json'
          WHERE rollout_id = (SELECT current_rollout_id FROM session_history_heads WHERE session_id = ?)`).run(sid),
    },
    {
      label: 'missing history state',
      apply: (db: ReturnType<typeof getDb>, sid: string) =>
        db.prepare('DELETE FROM context_compaction_session_history_state WHERE session_id = ?').run(sid),
    },
  ])('isolates an unreadable session with corrupt $label while recovering other interrupted sessions', async ({ apply }) => {
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const corrupt = await seedRunningSession(storage, 'a-corrupt-session', 10)
    await seedRunningSession(storage, 'b-healthy-session', 20)
    apply(getDb(), 'a-corrupt-session', corrupt.userMessageId)
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const recoveries = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()

    expect(recoveries.map((recovery) => recovery.sessionId)).toEqual(['b-healthy-session'])
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('a-corrupt-session'), expect.any(HbsHarnessStorageSessionDecodeError))
    expect((await storage.load('b-healthy-session'))?.turns.map((turn) => turn.status)).toEqual(['failed'])
    expect(getDb().prepare('SELECT status FROM hbs_harness_core_turns WHERE session_id = ?').get('a-corrupt-session'))
      .toEqual({ status: 'running' })
  })

  it.each(['no output', 'pending assistant', 'pending tool call', 'damaged prefix'] as const)(
    'uses the cold checkpoint recovery boundary with %s',
    async (scenario) => {
      const id = 'compacted-running-session'
      createSession({
        id,
        title: id,
        createdAt: 1,
        updatedAt: 1,
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      const messages = ([
        ['old-input', 'user', 'previous input'],
        ['old-output', 'assistant', 'preserve original older body'],
        ['recent-input', 'user', 'recent input'],
        ['recent-output', 'assistant', 'recent output'],
        ['running-input', 'user', 'working now'],
      ] as const).map(([messageId, role, text], index): HarnessMessage => ({
        id: messageId,
        role,
        content: [{ type: 'text', text }],
        createdAt: index + 1,
      }))
      const pendingTool = { id: 'interrupted-call', name: 'test-tool', arguments: {}, argumentsJson: '{}' }
      const pendingAssistant = scenario === 'pending assistant' || scenario === 'pending tool call'
        ? {
            id: 'pending',
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: 'retained pending text' }],
            createdAt: 6,
            ...(scenario === 'pending tool call' ? { toolCalls: [pendingTool] } : {}),
          }
        : undefined
      const interrupted: HarnessSessionSnapshot = {
        schemaVersion: 1,
        id,
        revision: 0,
        createdAt: 1,
        updatedAt: 6,
        messages,
        turns: [
          { id: 'old-turn', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'old-input', outputMessageIds: ['old-output'] },
          { id: 'recent-turn', status: 'completed', startedAt: 3, completedAt: 4, inputMessageId: 'recent-input', outputMessageIds: ['recent-output'] },
          {
            id: 'running-turn',
            status: 'running',
            startedAt: 5,
            inputMessageId: 'running-input',
            assistantMessageId: 'terminal',
            outputMessageIds: [],
            runtimeId: 'before-restart',
            samplingCheckpoint: {
              requestId: 'original-request',
              modelTurn: 1,
              attempt: 1,
              messageIds: messages.map(message => message.id),
              contextCheckpointIds: ['compact'],
            },
            ...(pendingAssistant ? { pendingAssistant } : {}),
          },
        ],
        contextCheckpoints: [{
          id: 'compact',
          createdAt: 2,
          sourceMessageCount: 2,
          sourceMessageIds: ['old-input', 'old-output'],
          summary: [{ type: 'text', text: 'retained summary' }],
          estimatedTokensBefore: 20,
          estimatedTokensAfter: 7,
        }],
      }
      const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
      await storage.save(interrupted, null)
      if (scenario === 'damaged prefix') {
        getDb().prepare('UPDATE messages SET content = ? WHERE session_id = ? AND id = ?').run('tampered', id, 'old-output')
      }
      await closeDatabase()
      const fallback = vi.spyOn(HbsHarnessStorage.prototype, 'load')
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      const recovered = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
      if (scenario === 'damaged prefix') {
        expect(recovered).toEqual([])
        expect(fallback).toHaveBeenCalledExactlyOnceWith(id)
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(id), expect.any(HbsHarnessStorageSessionDecodeError))
        expect(getDb().prepare('SELECT status FROM hbs_harness_core_turns WHERE session_id = ? AND turn_id = ?')
          .get(id, 'running-turn')).toEqual({ status: 'running' })
        return
      }
      expect(recovered.map(value => value.sessionId)).toEqual([id])
      expect(fallback).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()

      const reloaded = await storage.load(id)
      expect(reloaded?.revision).toBe(1)
      expect(reloaded?.messages.slice(0, messages.length)).toEqual(messages)
      expect(reloaded?.contextCheckpoints).toEqual(interrupted.contextCheckpoints)
      expect(reloaded?.turns.slice(0, 2)).toEqual(interrupted.turns.slice(0, 2))
      expect(reloaded?.turns.at(-1)).toMatchObject({
        status: pendingAssistant ? 'completed' : 'failed',
        samplingCheckpoint: interrupted.turns.at(-1)!.samplingCheckpoint,
      })
      expect(reloaded?.turns.at(-1)?.pendingAssistant).toBeUndefined()
      if (pendingAssistant) {
        expect(reloaded?.messages.slice(messages.length).some(message => message.content.some(
          part => part.type === 'text' && part.text.includes('retained pending text'),
        ))).toBe(true)
      }
      if (scenario === 'pending tool call') {
        expect(reloaded?.messages.find(message => message.toolResult?.callId === pendingTool.id))
          .toMatchObject({ toolResult: { status: 'cancelled', isError: true }, metadata: { executed: false } })
      }
    },
  )

  it.each(['mixed root', 'inherited', 'old database without proof', 'damaged witness', 'damaged ancestor', 'damaged image', 'changed owner'] as const)(
    'recovers a compacted tool and attachment history safely (%s)',
    async scenario => {
      const sourceId = 'compacted-mixed-source'
      const inherited = scenario === 'inherited' || scenario === 'damaged ancestor'
      const id = inherited ? 'compacted-mixed-child' : sourceId
      createSession({
        id: sourceId,
        title: sourceId,
        createdAt: 1,
        updatedAt: 1,
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      const oldCall = { id: 'old-call', name: 'lookup', arguments: { query: 'old' }, argumentsJson: '{"query":"old"}' }
      const oldMessages: HarnessMessage[] = [
        {
          id: 'old-user',
          role: 'user',
          createdAt: 1,
          content: [
            { type: 'text', text: 'original request' },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' }, name: 'old.png' },
          ],
        },
        { id: 'old-call-message', role: 'assistant', createdAt: 2, content: [], toolCalls: [oldCall] },
        {
          id: 'old-result',
          role: 'tool',
          createdAt: 3,
          content: [{ type: 'text', text: 'old tool result' }],
          toolResult: { callId: oldCall.id, toolName: oldCall.name, status: 'completed', isError: false },
        },
        {
          id: 'old-answer',
          role: 'assistant',
          createdAt: 4,
          content: [{ type: 'text', text: 'old answer' }],
          metadata: createHbsHarnessCoreAssistantMetadata({ requestId: 'old-request', userMessageId: 'old-user' }),
        },
      ]
      const initial: HarnessSessionSnapshot = {
        schemaVersion: 1,
        id: sourceId,
        revision: 0,
        createdAt: 1,
        updatedAt: 4,
        messages: oldMessages,
        turns: [{
          id: 'old-turn',
          status: 'completed',
          startedAt: 1,
          completedAt: 4,
          inputMessageId: 'old-user',
          assistantMessageId: 'old-answer',
          outputMessageIds: ['old-call-message', 'old-result', 'old-answer'],
        }],
        contextCheckpoints: [{
          id: 'mixed-checkpoint',
          createdAt: 4,
          sourceMessageCount: oldMessages.length,
          sourceMessageIds: oldMessages.map(message => message.id),
          summary: [{ type: 'text', text: 'old work summarized' }],
          estimatedTokensBefore: 500,
          estimatedTokensAfter: 10,
        }],
      }
      const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
      await storage.save(initial, null)
      if (inherited) {
        createHbsHarnessCoreSessionBranchThrough({
          sourceSessionId: sourceId,
          throughMessageId: 'old-answer',
          targetSession: { id, title: id, createdAt: 10, updatedAt: 10 },
        })
      }
      const before = (await storage.load(id))!
      const contextCheckpoints = before.contextCheckpoints.length ? before.contextCheckpoints : [{
        ...initial.contextCheckpoints[0]!,
        id: 'child-checkpoint',
        sourceMessageIds: before.messages.map(message => message.id),
      }]
      const checkpointId = contextCheckpoints.at(-1)!.id
      const messages = [...before.messages, {
        id: 'recent-user',
        role: 'user' as const,
        createdAt: 11,
        content: [
          { type: 'text' as const, text: 'new request' },
          { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png' as const, data: 'dGFpbA==' }, name: 'recent.png' },
        ],
      }]
      const call = { id: 'pending-call', name: 'lookup', arguments: { query: 'recent' }, argumentsJson: '{"query":"recent"}' }
      const interrupted: HarnessSessionSnapshot = {
        ...before,
        revision: before.revision + 1,
        updatedAt: 11,
        messages,
        contextCheckpoints,
        turns: [...before.turns, {
          id: 'new-turn',
          inputMessageId: 'recent-user',
          outputMessageIds: [],
          assistantMessageId: 'new-answer',
          status: 'running',
          startedAt: 11,
          runtimeId: 'previous-process',
          samplingCheckpoint: {
            requestId: 'new-request',
            modelTurn: 1,
            attempt: 1,
            messageIds: messages.map(message => message.id),
            contextCheckpointIds: [checkpointId],
          },
          pendingAssistant: { id: 'pending-observation', role: 'assistant', content: [], createdAt: 11, toolCalls: [call] },
        }],
      }
      await storage.save(interrupted, before.revision)
      const database = getDb()
      const readProof = (revision: number) => getDb().transaction(() => readCoreCheckpointReadProofStamp(getDb(), id, revision))()
      expect(readProof(interrupted.revision)?.checkpointId).toBe(checkpointId)

      if (scenario === 'mixed root') {
        const siblingId = 'unrelated-attachment-chat'
        createSession({
          id: siblingId,
          title: siblingId,
          createdAt: 1,
          updatedAt: 1,
          hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
          harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
        })
        await storage.save({ ...initial, id: siblingId, contextCheckpoints: [] }, null)
        database.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?').run('New title', 17, id)
        migrateSessionWebSearchPreferences(database, [], 'auto')
        expect(database.prepare("SELECT json_extract(metadata, '$.webSearchExecution') FROM sessions WHERE id = ?").pluck().get(id)).toBe('auto')
        expect(readProof(interrupted.revision)?.checkpointId).toBe(checkpointId)
      } else if (scenario === 'old database without proof') {
        database.prepare('DELETE FROM hbs_core_checkpoint_read_proofs WHERE session_id = ?').run(id)
      } else if (scenario === 'damaged witness') {
        database.prepare('UPDATE hbs_core_checkpoint_read_proof_payloads SET prefix_json = ? WHERE session_id = ?').run('[]', id)
        expect(readProof(interrupted.revision)).toBeUndefined()
      } else if (scenario === 'damaged ancestor') {
        const sourcePosition = getSessionHistoryLineageHead(database, sourceId)
        database.prepare(`UPDATE session_history_entries SET payload_json = json_set(payload_json, '$.message.content', 'tampered')
          WHERE rollout_id = ? AND message_id = 'old-answer'`).run(sourcePosition.rolloutId)
        expect(readProof(interrupted.revision)).toBeUndefined()
      } else if (scenario === 'damaged image') {
        database.prepare('UPDATE session_image_blobs SET bytes = ? WHERE bytes = ?')
          .run(Buffer.from('wrong content'), Buffer.from('hello'))
        expect(readProof(interrupted.revision)).toBeUndefined()
      } else if (scenario === 'changed owner') {
        database.prepare(`UPDATE sessions SET metadata = substr(metadata, 1, length(metadata) - 1)
          || ',"harnessSessionTranscriptOwnerV1":{"schemaVersion":1,"owner":"legacy"}}' WHERE id = ?`).run(id)
        expect(readProof(interrupted.revision)).toBeUndefined()
      }

      await closeDatabase()
      const fullLoad = vi.spyOn(HbsHarnessStorage.prototype, 'load')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const recovered = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
      if (scenario === 'damaged ancestor' || scenario === 'damaged image' || scenario === 'changed owner') {
        expect(recovered).toEqual([])
        expect(fullLoad).toHaveBeenCalledExactlyOnceWith(id)
        expect(error).toHaveBeenCalledWith(expect.stringContaining(id), expect.any(HbsHarnessStorageSessionDecodeError))
        return
      }
      expect(recovered.map(value => value.sessionId)).toEqual([id])
      expect(fullLoad).not.toHaveBeenCalled()
      const snapshot = await storage.load(id)
      expect(snapshot?.messages.slice(0, messages.length)).toEqual(messages)
      expect(snapshot?.contextCheckpoints).toEqual(contextCheckpoints)
      expect(snapshot?.turns.at(-1)).toMatchObject({ status: 'completed', outcome: { retryable: true } })
      expect(snapshot?.messages.find(message => message.toolResult?.callId === call.id))
        .toMatchObject({ toolResult: { status: 'cancelled', isError: true }, metadata: { executed: false } })
      expect(readProof(interrupted.revision + 1)?.checkpointId).toBe(checkpointId)
    },
  )

  it('recovers healthy sessions despite orphaned turns or arbitrary per-session exceptions', async () => {
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const broken = await seedRunningSession(storage, 'broken', 10)
    await seedRunningSession(storage, 'healthy', 20)
    const database = getDb()
    database.pragma('foreign_keys = OFF')
    try {
      database.prepare('DELETE FROM messages WHERE session_id = ? AND id = ?').run('broken', broken.userMessageId)
    } finally {
      database.pragma('foreign_keys = ON')
    }
    await closeDatabase()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const recovered = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
    expect(recovered.map(item => item.sessionId)).toEqual(['healthy'])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('broken'), expect.any(Error))
    await expect(storage.loadForTurn('broken')).rejects.toThrow('foreign_key_check')
    expect((await storage.loadForTurn('healthy'))?.turns[0]?.status).toBe('failed')
    expect(getDb().prepare('SELECT status FROM hbs_harness_core_turns WHERE session_id = ?').pluck().get('broken')).toBe('running')

    errors.mockClear()
    await seedRunningSession(storage, 'broken-session-1', 30)
    await seedRunningSession(storage, 'broken-session-2', 40)
    await seedRunningSession(storage, 'healthy-session', 50)
    const realLoad = HbsHarnessStorage.prototype.load
    vi.spyOn(HbsHarnessStorage.prototype, 'load').mockImplementation(async function (this: HbsHarnessStorage, sessionId: string) {
      if (sessionId === 'broken-session-1') throw new Error('hbs_harness_core_projection_count_mismatch')
      if (sessionId === 'broken-session-2') throw new TypeError('corrupted outcomeJson structure')
      return realLoad.call(this, sessionId)
    })
    const secondRecovered = await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
    expect(secondRecovered.map(item => item.sessionId)).toEqual(['healthy-session'])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('broken-session-1'), expect.objectContaining({ message: 'hbs_harness_core_projection_count_mismatch' }))
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('broken-session-2'), expect.objectContaining({ message: 'corrupted outcomeJson structure' }))
  })
})

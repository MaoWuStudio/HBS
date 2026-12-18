// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { HARNESS_NESTED_TOOL_METADATA_KEY } from '@hongbaoshu/harness-core'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { compactRendererSessionIndexEntry } from '@shared/chat/sessionIndexProjection'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getLatestUserMessage,
  getMessagePage,
  getMessages,
  getMessagesByIds,
  getRecentPredictionMessages,
  getSessionById,
  getSessionsByIds,
  listLiveSessionIndexCandidates,
  listTrashedSessions,
  type DbMessage,
} from './app-database'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from './hbs-harness-core-session-history-read'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { lastDashboardRequestRoute } from './last-dashboard-request-route'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import {
  ensureMessageReadIndexes,
  INTERRUPTED_ASSISTANT_MESSAGE_INDEX,
  INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE,
  LATEST_USER_MESSAGE_INDEX,
  LATEST_USER_MESSAGE_PREDICATE,
} from './message-read-indexes'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './product-visible-message-count'
import {
  ensureSessionReadIndexes,
  MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE,
  TRASHED_SESSION_INDEX,
} from './session-read-indexes'
import {
  getSessionsByIdsFromDatabase,
  listLiveSessionIndexFromDatabase,
  listSessionWorkspacePathsInDatabase,
  listTrashedSessionsFromDatabase,
} from './session-read-model'
import { projectRendererSessionInfo } from '../session-index-projection'

describe('message read indexes', () => {
  let database: Database.Database

  beforeEach(() => {
    database = new Database(':memory:')
    database.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE messages (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        metadata TEXT,
        timestamp INTEGER NOT NULL,
        history_sequence INTEGER NOT NULL,
        is_complete INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (session_id, id),
        UNIQUE (session_id, history_sequence)
      );
      CREATE INDEX idx_messages_session_ts
        ON messages(session_id, timestamp);
    `)
    const insert = database.prepare(`
      INSERT INTO messages (
        id, session_id, role, content, timestamp, history_sequence
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    database.transaction(() => {
      insert.run('u1', 'session-a', 'user', 'newest user', 40, 1)
      insert.run('a-empty', 'session-a', 'assistant', '   ', 50, 2)
      insert.run('a1', 'session-a', 'assistant', 'older assistant', 20, 3)
      insert.run('a2', 'session-a', 'assistant', 'latest assistant', 30, 4)
      insert.run('other', 'session-b', 'assistant', 'other session', 100, 1)
    })()
  })

  afterEach(() => {
    database.close()
  })

  it('is idempotent across repeated startup schema ensures', () => {
    ensureMessageReadIndexes(database)
    ensureMessageReadIndexes(database)

    const indexes = database.prepare(`
      SELECT name, sql
      FROM sqlite_schema
      WHERE type = 'index' AND name = ?
    `).all(LATEST_USER_MESSAGE_INDEX) as Array<{ name: string; sql: string }>
    expect(indexes).toHaveLength(1)
    expect(indexes[0]?.sql).toContain(`WHERE ${LATEST_USER_MESSAGE_PREDICATE}`)
  })

  it('pages visible messages through the partial index and tracks visibility changes', () => {
    ensureMessageReadIndexes(database)
    const sql = `SELECT id FROM messages WHERE session_id=? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
      ORDER BY history_sequence DESC, rowid DESC LIMIT 2`
    const plan = database.prepare('EXPLAIN QUERY PLAN ' + sql).all('session-a') as { detail: string }[]
    expect(plan.some(row => row.detail.includes('idx_messages_visible_history'))).toBe(true)
    const page = database.prepare(sql).pluck()
    expect(page.all('session-a')).toEqual(['a2', 'a1'])
    const update = database.prepare("UPDATE messages SET metadata=? WHERE id='a2'")
    update.run(JSON.stringify({
      harnessCoreMessageV1: {
        modelVisibility: 'history_only',
        metadata: {
          [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'parent', modelTurn: 1 },
        },
      },
    }))
    expect(page.all('session-a')).toEqual(['a1', 'a-empty'])
    update.run('{invalid')
    expect(page.all('session-a')).toEqual(['a2', 'a1'])
  })

  it('uses a bounded partial index for the latest persisted user Turn', () => {
    ensureMessageReadIndexes(database)
    const query = `
      SELECT id, history_sequence
      FROM messages INDEXED BY ${LATEST_USER_MESSAGE_INDEX}
      WHERE session_id = ? AND ${LATEST_USER_MESSAGE_PREDICATE}
      ORDER BY history_sequence DESC
      LIMIT 1
    `
    const row = database.prepare(query).get('session-a')
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all('session-a') as Array<{ detail: string }>

    expect(row).toEqual({ id: 'u1', history_sequence: 1 })
    expect(plan.some((entry) => entry.detail.includes(
      `USING INDEX ${LATEST_USER_MESSAGE_INDEX}`,
    ))).toBe(true)
    expect(plan.some((entry) => entry.detail.includes('USE TEMP B-TREE'))).toBe(false)
  })

  it('keeps session-list latest timestamps on the existing covering index and message pages on the sequence index', () => {
    const timestampPlan = database.prepare(`
      EXPLAIN QUERY PLAN
      SELECT
        s.id,
        (
          SELECT MAX(timestamp)
          FROM messages
          WHERE messages.session_id = s.id
        ) AS lastMessageAt
      FROM sessions s
      ORDER BY COALESCE(lastMessageAt, s.updated_at) DESC
    `).all() as Array<{ detail: string }>

    expect(timestampPlan.some((row) => (
      row.detail.includes('SEARCH messages USING COVERING INDEX idx_messages_session_ts')
      && row.detail.includes('session_id=?')
    ))).toBe(true)

    const pagePlan = database.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, history_sequence
      FROM messages
      WHERE session_id = ?
        AND role <> 'tool'
        AND history_sequence < ?
      ORDER BY history_sequence DESC, rowid DESC
      LIMIT ?
    `).all('session-a', 100, 65) as Array<{ detail: string }>

    expect(pagePlan.some((row) => (
      row.detail.includes('SEARCH messages USING INDEX sqlite_autoindex_messages_2')
      && row.detail.includes('session_id=?')
      && row.detail.includes('history_sequence<?')
    ))).toBe(true)
    expect(pagePlan.some((row) => row.detail.includes('USE TEMP B-TREE'))).toBe(false)
  })

  it('keeps startup interruption discovery off the complete-message table', () => {
    const insert = database.prepare(`
      INSERT INTO messages (
        id, session_id, role, content, timestamp, history_sequence
      ) VALUES (?, ?, 'assistant', 'complete', ?, ?)
    `)
    database.transaction(() => {
      for (let index = 0; index < 1_100; index += 1) {
        insert.run(`bulk-${index}`, `session-${index}`, index + 1, index + 10)
      }
      database.prepare(`
        UPDATE messages
        SET is_complete = 0
        WHERE id = 'bulk-1099'
      `).run()
    })()

    ensureMessageReadIndexes(database)
    const query = `
      SELECT DISTINCT session_id AS sessionId
      FROM messages
      WHERE ${INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE}
      ORDER BY session_id ASC
    `
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{
      detail: string
    }>

    expect(database.prepare(query).all()).toEqual([{ sessionId: 'session-1099' }])
    expect(plan.some((row) => row.detail.includes(
      INTERRUPTED_ASSISTANT_MESSAGE_INDEX,
    ))).toBe(true)
  })
})

describe('session read model index fast path', () => {
  let database: Database.Database

  beforeEach(() => {
    database = new Database(':memory:')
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
        session_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      );
      CREATE INDEX idx_messages_session_ts
        ON messages(session_id, timestamp);
    `)
    ensureSessionReadIndexes(database)
  })

  afterEach(() => {
    database.close()
  })

  it('produces identical compact Renderer session index entries while omitting oversized metadata blobs', () => {
    const insertSession = database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const insertMessage = database.prepare(`
      INSERT INTO messages (id, session_id, timestamp)
      VALUES (?, ?, ?)
    `)

    const largePromptBlob = 'P'.repeat(64 * 1024)
    database.transaction(() => {
      insertSession.run(
        'session-rich',
        'Rich conversation',
        100,
        200,
        3,
        JSON.stringify({
          preferredBackendType: 'native_agent',
          preferredModelId: 'api::openai::gpt-5.2',
          preferredWorkspacePath: 'F:/SampleProject',
          preferredWorkspaceCollectionId: 'collection-hbs',
          extensionAssistantApp: {
            extensionId: 'ext-clause',
            packageId: 'template.native-assistant',
            appId: 'assistant',
          },
          status: 'active',
          summary: 'Summary text',
          taskDescription: 'Task description',
          sdkSessionId: 'sdk-1',
          parentSessionId: 'parent-root',
          dependsOn: ['dep-a', 42, 'dep-b'],
          pinned: true,
          archivedAt: '1700000000000',
          archiveReason: 'auto',
          archiveExcluded: false,
          workContext: {
            runPosture: 'normal-task',
            unrelated: largePromptBlob,
            projectRef: { projectId: 'project', kind: 'user-project', name: 'Proj', metadata: { visible: true } },
            workspaceBinding: {
              workspaceId: 'ws-1',
              kind: 'external-folder',
              name: 'HongBaoShu',
              rootPath: 'F:/SampleProject',
            },
          },
          agentConfig: {
            id: 'agent-1',
            backendType: 'codex',
            model: 'fallback-model',
            systemPrompt: largePromptBlob,
          },
          agentPromptAssembly: {
            compiledPrompt: largePromptBlob,
          },
        }),
      )
      insertMessage.run('m1', 'session-rich', 550)

      insertSession.run(
        'session-null-parent-and-malformed',
        'Null parent and malformed scalars',
        120,
        320,
        1,
        JSON.stringify({
          agentConfig: {
            backendType: 'codex',
            model: 'gpt-5-codex',
          },
          parentSessionId: null,
          summary: { malformed: true },
          pinned: 1,
          localToolSession: true,
          localToolRun: { workspacePath: 'F:/Tools' },
          conversationContext: {
            lifecycle: { kind: 'persistent' },
            interactionKind: 'standard',
            workspace: { path: 'F:/Fallback' },
          },
        }),
      )

      insertSession.run(
        'session-selection-ai',
        'Selection AI session',
        130,
        280,
        2,
        JSON.stringify({
          backendType: 'grok_build',
          model: 'grok-4',
          selectionAiRun: { surface: 'documents', largeResult: largePromptBlob },
          conversationContext: {
            channel: 'document.selection',
            workspace: { path: 'F:/Docs' },
          },
        }),
      )

      insertSession.run('session-null-meta', 'Null metadata', 90, 150, 0, null)

      insertSession.run(
        'session-trashed',
        'Trashed session',
        140,
        900,
        4,
        JSON.stringify({
          trashKind: 'session',
          trashedAt: '2026-11-11T00:00:00.000Z',
        }),
      )

      insertSession.run(
        'session-child-task',
        'Subagent task',
        150,
        950,
        2,
        JSON.stringify({
          [AGENT_TASK_METADATA_KEY]: {
            version: 1,
            taskId: 'task-1',
            rootSessionId: 'session-rich',
            parentSessionId: 'session-rich',
          },
          agentPromptAssembly: { compiledPrompt: largePromptBlob },
        }),
      )
    })()

    const fastCandidates = listLiveSessionIndexFromDatabase(database)
    const fullCandidates = getSessionsByIdsFromDatabase(database, [
      'session-rich', 'session-null-parent-and-malformed', 'session-selection-ai', 'session-null-meta',
    ])

    expect(fastCandidates.map((row) => row.id)).toEqual([
      'session-rich',
      'session-null-parent-and-malformed',
      'session-selection-ai',
      'session-null-meta',
    ])

    const richFastCandidate = fastCandidates.find((row) => row.id === 'session-rich')
    expect(JSON.stringify(richFastCandidate?.metadata ?? {}).length).toBeLessThan(2048)

    const fastIndex = fastCandidates.map((session) => (
      compactRendererSessionIndexEntry(projectRendererSessionInfo(session))
    ))
    const referenceIndex = fullCandidates.map((session) => (
      compactRendererSessionIndexEntry(projectRendererSessionInfo(session))
    ))

    expect(fastIndex).toEqual(referenceIndex)
    expect(fastIndex.find((row) => row.id === 'session-rich')?.extensionAssistantApp).toEqual({
      extensionId: 'ext-clause',
      packageId: 'template.native-assistant',
      appId: 'assistant',
    })
    const paths = listSessionWorkspacePathsInDatabase(database)
    expect(paths.find(row => row.id === 'session-rich')).toMatchObject({
      preferredWorkspacePath: 'F:/SampleProject',
      bindingRootPath: 'F:/SampleProject',
    })
    expect(paths.map(row => row.id)).toContain('session-trashed')
    expect(paths.every(row => !Object.hasOwn(row, 'metadata'))).toBe(true)
  })

  it('projects trash markers and lifecycle fields without decoding unrelated metadata or opening messages', () => {
    const heavy = 'private-tool-output'.repeat(65536)
    database.prepare('INSERT INTO sessions VALUES (?, ?, 1, 2, 7, ?)').run('id', 'Title', JSON.stringify({
      trashKind: 'session',
      trashedAt: '2026-12-01',
      trashItemId: 'old-id',
      futureField: heavy,
      localToolRun: { result: heavy },
      conversationContext: { surface: 'editor', channel: 'document.selection' },
    }))
    const parse = vi.spyOn(JSON, 'parse')
    const prepare = vi.spyOn(database, 'prepare')
    try {
      const [row] = listTrashedSessionsFromDatabase(database)
      expect(row?.metadata).toMatchObject({
        trashItemId: 'old-id',
        localToolRun: {},
        conversationContext: { surface: 'editor' },
      })
      expect(row?.metadata).not.toHaveProperty('futureField')
      expect(parse.mock.calls.every(([input]) => !input.includes('private-tool-output'))).toBe(true)
      expect(prepare.mock.calls.every(([sql]) => !sql.includes('FROM messages'))).toBe(true)
    } finally {
      parse.mockRestore()
      prepare.mockRestore()
    }
    expect(listLiveSessionIndexFromDatabase(database, ['missing', 'id'])).toEqual([])
  })

  it('serves the startup web-search migration guard from its partial index without table scans', () => {
    const insertSession = database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    insertSession.run(
      'migrated-session',
      'Migrated',
      10,
      20,
      0,
      JSON.stringify({ webSearchExecution: 'provider_native' }),
    )

    const guardQuery = `
      SELECT 1
      FROM sessions INDEXED BY idx_sessions_missing_web_search_exec
      WHERE ${MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE}
      LIMIT 1
    `
    expect(database.prepare(guardQuery).get()).toBeUndefined()

    const plan = database.prepare(`EXPLAIN QUERY PLAN ${guardQuery}`)
      .all() as Array<{ detail: string }>
    expect(plan.some((entry) => entry.detail.includes('idx_sessions_missing_web_search_exec'))).toBe(true)

    insertSession.run('legacy-session', 'Legacy', 11, 21, 0, JSON.stringify({ summary: 'needs migration' }))
    expect(database.prepare(guardQuery).get()).toEqual({ 1: 1 })
  })
})

describe('application database bounded reads, pages, and dashboard route recovery', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-bounded-reads-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function pageMessage(id: string, role: string, content: string, timestamp: number): DbMessage {
    return {
      id,
      sessionId: 'message-page-session',
      role,
      content,
      timestamp,
      isComplete: true,
    }
  }

  it('filters the persistent Trash scan in SQLite and chunks exact session reads', () => {
    const database = getDb()
    const insert = database.prepare(`
      INSERT INTO sessions (
        id, title, created_at, updated_at, message_count, metadata
      ) VALUES (?, ?, ?, ?, 0, ?)
    `)
    const activeIds = Array.from({ length: 1_205 }, (_, index) => `active-${index}`)
    const trashedIds = Array.from({ length: 7 }, (_, index) => `trashed-${index}`)
    database.transaction(() => {
      activeIds.forEach((id, index) => {
        insert.run(id, `Active ${index}`, index, index, JSON.stringify({ index }))
      })
      insert.run('malformed-live', 'Malformed live', 2_000, 2_000, '{not-json')
      trashedIds.forEach((id, index) => {
        insert.run(id, `Trashed ${index}`, index, index, JSON.stringify({
          trashKind: 'session',
          trashedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        }))
      })
    })()

    const requestedIds = [
      ...activeIds.slice().reverse(),
      ...trashedIds,
      ...Array.from({ length: 32_000 }, (_, index) => `missing-${index}`),
      ' active-1204 ',
    ]
    const selected = getSessionsByIds(requestedIds)
    expect(selected).toHaveLength(activeIds.length + trashedIds.length)
    expect(selected[0]?.id).toBe('active-1204')
    expect(selected.at(-1)?.id).toBe('trashed-6')
    expect(listLiveSessionIndexCandidates()).toHaveLength(activeIds.length + 1)
    expect(listTrashedSessions().map((session) => session.id)).toEqual(
      trashedIds.slice().reverse(),
    )

    const traced = vi.spyOn(database, 'prepare')
    listTrashedSessions()
    const [query] = traced.mock.calls[0]!
    traced.mockRestore()
    const plan = database.prepare('EXPLAIN QUERY PLAN ' + query).all() as Array<{ detail: string }>
    expect(query).not.toMatch(/FROM messages/i)
    expect(plan.map(row => row.detail).join(' ')).toContain(TRASHED_SESSION_INDEX)
    expect(plan.map(row => row.detail).join(' ')).not.toContain('TEMP B-TREE')
  })

  it('preserves history order while reading more than one SQL bind chunk', () => {
    createSession({
      id: 'message-session',
      title: 'Large history',
      createdAt: 1,
      updatedAt: 1,
    })
    const messages: DbMessage[] = Array.from({ length: 1_005 }, (_, index) => ({
      id: `m-${index.toString().padStart(4, '0')}`,
      sessionId: 'message-session',
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message ${index}`,
      timestamp: index + 1,
      isComplete: true,
    }))
    appendLegacySessionHistoryForTest('message-session', messages)

    const selected = getMessagesByIds(
      'message-session',
      messages.map((message) => message.id).reverse(),
    )

    expect(selected).toHaveLength(messages.length)
    expect(selected[0]?.id).toBe('m-0000')
    expect(selected.at(-1)?.id).toBe('m-1004')
    expect(selected.map((message) => message.historySequence))
      .toEqual(Array.from({ length: 1_005 }, (_, index) => index + 1))
    expect(getLatestUserMessage('message-session')?.id).toBe('m-1004')
  })

  it('reads bounded prediction excerpts and paginates visible messages without tool rows or image payloads', () => {
    createSession({
      id: 'message-page-session',
      title: 'Message page',
      createdAt: 1,
      updatedAt: 1,
    })
    appendLegacySessionHistoryForTest('message-page-session', [
      pageMessage('u1', 'user', 'old', 1),
      pageMessage('u2', 'user', 'question', 2),
      pageMessage('t1', 'tool', 'tool result', 3),
      pageMessage('a1', 'assistant', 'start' + 'x'.repeat(3000) + 'end', 4),
    ])

    const read = vi.spyOn(getDb(), 'prepare')
    try {
      const excerpts = getRecentPredictionMessages('message-page-session', 2, 50)
      expect(excerpts[0]).toEqual({ role: 'user', content: 'question' })
      expect(excerpts[1]?.content).toMatch(/^start.*end$/u)
      expect(excerpts[1]?.content.length).toBeLessThan(110)
      expect(read.mock.calls.some(([sql]) => /session_image_blobs|SELECT b\.bytes/u.test(sql))).toBe(false)
    } finally {
      read.mockRestore()
    }

    expect(getSessionById('message-page-session')?.messageCount).toBe(3)
    expect(getMessages('message-page-session').map((item) => item.id)).toEqual(['u1', 'u2', 't1', 'a1'])
    expect(getMessagePage({ sessionId: 'message-page-session', limit: 2 })).toMatchObject({
      messages: [{ id: 'u2' }, { id: 'a1' }],
      hasMore: true,
    })
    expect(getMessagePage({ sessionId: 'message-page-session', beforeMessageId: 'u2', limit: 2 })).toMatchObject({
      messages: [{ id: 'u1' }],
      hasMore: false,
    })
    expect(getMessagePage({ sessionId: 'message-page-session', beforeMessageId: 't1', limit: 2 })).toMatchObject({
      messages: [],
      hasMore: false,
    })
  })

  it('degrades a single corrupted image blob on page read without crashing sibling messages', async () => {
    createSession({
      id: 'core-image-page',
      title: 'Core image page',
      createdAt: 1,
      updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await harnessStorage.save({
      schemaVersion: 1,
      id: 'core-image-page',
      revision: 0,
      createdAt: 10,
      updatedAt: 10,
      messages: [
        {
          id: 'u-bad-image',
          role: 'user',
          createdAt: 10,
          content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
        },
        {
          id: 'a-healthy',
          role: 'assistant',
          createdAt: 11,
          content: [{ type: 'text', text: 'Healthy reply stays visible.' }],
        },
      ],
      turns: [],
      contextCheckpoints: [],
    }, null)

    const db = getDb()
    db.prepare('UPDATE session_image_blobs SET bytes = ?').run(Buffer.from('damaged-blob'))

    const page = db.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(db, {
      sessionId: 'core-image-page',
      limit: 10,
      includeAssistantImageContent: true,
    }))()
    expect(page.messages).toHaveLength(2)
    expect(page.messages[0]).toMatchObject({
      id: 'u-bad-image',
      content: expect.stringContaining('图片数据损坏或已丢失'),
    })
    expect(page.messages[1]).toMatchObject({
      id: 'a-healthy',
      content: 'Healthy reply stays visible.',
    })
  })

  it('recovers only the latest completed turn’s actual credential and endpoint within its own session', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE hbs_harness_core_turns(session_id, assistant_message_id, model_id, status, turn_ordinal);
        CREATE TABLE messages(session_id, id, role, is_complete, metadata)`)
      const insert = db.prepare('INSERT INTO hbs_harness_core_turns VALUES (?, ?, ?, ?, ?)')
      insert.run('session', 'reply', 'gpt-6-luna', 'completed', 0)
      const metadata = JSON.stringify({
        harnessCoreMessageV1: {
          metadata: {
            hbsProviderMessageMetadataV1: {
              schemaVersion: 1,
              metadata: {
                providerCredentialRouting: { provider: 'openai', credentialId: 'actual-key' },
                providerDispatchRecord: { contextWindowIdentity: { provider: 'openai', endpointFingerprint: 'official' } },
              },
            },
          },
        },
      })
      const message = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)')
      message.run('other', 'reply', 'assistant', 1, metadata)
      expect(lastDashboardRequestRoute(db, 'session', 'official')).toBeUndefined()
      message.run('session', 'reply', 'assistant', 1, metadata)
      expect(lastDashboardRequestRoute(db, 'session', 'relay')).toBeUndefined()
      expect(lastDashboardRequestRoute(db, 'session', 'official')).toEqual({
        model: 'gpt-6-luna',
        credentialId: 'actual-key',
        endpointFingerprint: 'official',
      })
      for (const provider of ['google', 'google-vertex'] as const) {
        const model = 'gemini-3.8-flash'
        insert.run(provider, 'reply', model, 'completed', 0)
        message.run(provider, 'reply', 'assistant', 1, metadata.replaceAll('"openai"', JSON.stringify(provider)))
        expect(lastDashboardRequestRoute(db, provider, undefined, provider)).toEqual({
          model,
          credentialId: 'actual-key',
          endpointFingerprint: 'official',
        })
        expect(lastDashboardRequestRoute(db, provider, undefined, 'openai')).toBeUndefined()
      }
      insert.run('session', null, 'other-model', 'running', 1)
      expect(lastDashboardRequestRoute(db, 'session', 'official')).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

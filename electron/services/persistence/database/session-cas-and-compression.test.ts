// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import {
  decodeHarnessSessionSnapshot,
  decodeHarnessSessionSnapshotBoundary,
  readVerifiedHarnessSnapshotTransition,
  type HarnessMessage,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import { closeDatabase, createSession, deleteSession, getDb } from './app-database'
import {
  compressColdSessionTextBlobBatch,
  DEFAULT_COLD_TEXT_AGE_MS,
  hasColdCompressibleSessionTextBlobs,
} from './cold-text-compression'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from './hbs-harness-core-session-history-read'
import { encodeHarnessMessageToHbsDbMessage } from './hbs-harness-message-codec'
import { HbsHarnessStorage } from './hbs-harness-storage'
import {
  createHbsUserFileAttachmentsMetadata,
  HBS_USER_FILE_ATTACHMENTS_METADATA_KEY,
} from './hbs-user-file-attachments'
import { historyTextColumn, readHistoryTextRows } from './history-text-rows'
import { issueSessionCompleteDeletionAuthority } from './session-complete-deletion-authority'
import { scheduleSessionCompression } from './session-compression'
import { createSessionCompressionStep } from './session-compression-step'
import { readSessionFileAttachment, SessionFileAttachmentCache } from './session-file-attachments'
import {
  ensureSessionImageSchema,
  packSessionImages,
  retainSessionImages,
  SessionImageVerification,
  unpackSessionImages,
} from './session-image-storage'
import {
  compressTextBlobZstd,
  CORRUPTED_SESSION_TEXT_PLACEHOLDER,
  HISTORY_TEXT_REFS_TABLE,
  MESSAGE_TEXT_REFS_TABLE,
  packSessionTexts,
  SESSION_TEXT_BLOBS_TABLE,
  SESSION_TEXT_COMPRESSION_SKIP_TABLE,
  TEXT_BLOB_ENCODING_RAW,
  TEXT_BLOB_ENCODING_ZSTD,
  unpackSessionTexts,
} from './session-text-storage'
import { projectRendererMessagePage } from '../renderer-message-page-read-model'
import { readRendererToolResultTextInDatabase } from '../renderer-tool-result-readback'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'

function seedSession(id: string, updatedAt = 1): void {
  createSession({
    id,
    title: id,
    createdAt: updatedAt,
    updatedAt,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
}

function deleteCoreSession(id: string): void {
  const admission = tryAcquireMainSessionOperation({
    sessionId: id,
    owner: 'history_mutation',
  })
  if (!admission.ok) throw new Error(`Unable to admit deletion for ${id}`)
  try {
    const revocation = revokeMainSessionRuntimeAuthority(id, 'session_deleted')
    const authority = issueSessionCompleteDeletionAuthority(getDb(), {
      sessionIds: [id],
      runtimeAuthorityRevocations: [revocation],
    })
    deleteSession(id, { completeDeletionAuthority: authority })
  } finally {
    admission.lease.release()
  }
}

describe('session text CAS storage', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-text-cas-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  it('deduplicates identical body, thinking, segments, tool results and lineage snapshots into single CAS blobs with GC', async () => {
    seedSession('s1')
    seedSession('s2')
    const sharedAnswer = '这是一段重复出现在正文、分段与历史快照里的详细技术说明。'.repeat(40)
    const sharedThinking = '逐步分析系统瓶颈与数据结构设计。'.repeat(30)
    const largeToolOutput = 'const line = "content from file read";\n'.repeat(500)
    const toolPayload = JSON.stringify({
      ok: true,
      data: { path: 'src/app.ts', startLine: 1, endLine: 500, content: largeToolOutput },
    })

    const makeSnapshot = (sessionId: string): HarnessSessionSnapshot => decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 1,
      updatedAt: 20,
      messages: [
        { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: '请帮我检查文件并总结。'.repeat(20) }] },
        {
          id: 'a1',
          role: 'assistant',
          createdAt: 2,
          content: [{ type: 'text', text: sharedAnswer }],
          reasoning: sharedThinking,
          assistantParts: [
            { type: 'reasoning', text: sharedThinking },
            { type: 'text', text: sharedAnswer },
            { type: 'tool_call', callId: 'c1' },
          ],
          toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'src/app.ts' }, argumentsJson: '{"path":"src/app.ts"}' }],
        },
        {
          id: 't1',
          role: 'tool',
          createdAt: 3,
          content: [{ type: 'text', text: toolPayload }],
          toolResult: { callId: 'c1', toolName: 'read', status: 'completed', isError: false },
        },
        { id: 'a2', role: 'assistant', createdAt: 4, content: [{ type: 'text', text: sharedAnswer }] },
      ],
      turns: [{
        id: 'turn-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 4,
        inputMessageId: 'u1',
        assistantMessageId: 'a2',
        outputMessageIds: ['a1', 't1', 'a2'],
      }],
      contextCheckpoints: [],
    })

    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const snap1 = makeSnapshot('s1')
    const snap2 = makeSnapshot('s2')
    await storage.save(snap1, null)
    await storage.save(snap2, null)

    const db = getDb()
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_BLOBS_TABLE}`).pluck().get()).toBe(4)

    const inlineLengths = db.prepare(`
      SELECT sum(octet_length(content)) AS contentBytes,
             sum(octet_length(COALESCE(tool_calls, ''))) AS toolCallsBytes
      FROM messages WHERE session_id = 's1'
    `).get() as { contentBytes: number; toolCallsBytes: number }
    expect(inlineLengths.contentBytes).toBe(0)
    expect(inlineLengths.toolCallsBytes).toBeLessThan(512)

    expect((await storage.load('s1'))?.messages).toEqual(snap1.messages)
    expect((await storage.load('s2'))?.messages).toEqual(snap2.messages)

    deleteCoreSession('s1')
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_BLOBS_TABLE}`).pluck().get()).toBe(4)
    expect((await storage.load('s2'))?.messages).toEqual(snap2.messages)

    deleteCoreSession('s2')
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_BLOBS_TABLE}`).pluck().get()).toBe(0)
    expect(db.prepare(`SELECT count(*) FROM ${MESSAGE_TEXT_REFS_TABLE}`).pluck().get()).toBe(0)
    expect(db.prepare(`SELECT count(*) FROM ${HISTORY_TEXT_REFS_TABLE}`).pluck().get()).toBe(0)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('skips reading session_text_blobs for deferred tool results on history pages and reads them on demand', async () => {
    seedSession('lazy-tools')
    const fileContent = 'export const value = "large read_file body";\n'.repeat(600)
    const grepRows = Array.from({ length: 300 }, (_, i) => ({
      path: `src/file-${i % 10}.ts`,
      line: i + 1,
      text: `const matchedSymbol_${i} = computeValue(${i}); // repeated grep context`,
    }))
    const webBody = 'Paragraph of fetched web article content. '.repeat(400)
    const globEntries = Array.from({ length: 400 }, (_, i) => `src/modules/feature-${i}/index.ts`)

    const tools: Array<{ id: string; name: string; payload: string; expectedHead: string }> = [
      {
        id: 'call-read',
        name: 'read',
        payload: JSON.stringify({ ok: true, data: { path: 'src/big.ts', startLine: 1, endLine: 600, content: fileContent } }),
        expectedHead: fileContent.slice(0, 200),
      },
      {
        id: 'call-grep',
        name: 'grep',
        payload: JSON.stringify({ ok: true, data: { pattern: 'matchedSymbol', rows: grepRows } }),
        expectedHead: 'src/file-0.ts:1: const matchedSymbol_0',
      },
      {
        id: 'call-web',
        name: 'web_fetch',
        payload: JSON.stringify({ ok: true, data: { url: 'https://example.com', title: 'Example', excerpt: webBody } }),
        expectedHead: webBody.slice(0, 200),
      },
      {
        id: 'call-glob',
        name: 'glob',
        payload: JSON.stringify({ ok: true, data: { entries: globEntries } }),
        expectedHead: 'src/modules/feature-0/index.ts\nsrc/modules/feature-1/index.ts',
      },
    ]

    const messages: HarnessMessage[] = [
      { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'Inspect files.' }] },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 2,
        content: [],
        toolCalls: tools.map((t) => ({ id: t.id, name: t.name, arguments: {}, argumentsJson: '{}' })),
      },
      ...tools.map((t, index): HarnessMessage => ({
        id: `tr-${index}`,
        role: 'tool',
        createdAt: 3 + index,
        content: [{ type: 'text', text: t.payload }],
        toolResult: { callId: t.id, toolName: t.name, status: 'completed', isError: false },
      })),
      { id: 'a2', role: 'assistant', createdAt: 10, content: [{ type: 'text', text: 'All done.' }] },
    ]

    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'lazy-tools',
      revision: 0,
      createdAt: 1,
      updatedAt: 10,
      messages,
      turns: [{
        id: 'turn-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 10,
        inputMessageId: 'u1',
        assistantMessageId: 'a2',
        outputMessageIds: ['a1', ...tools.map((_, i) => `tr-${i}`), 'a2'],
      }],
      contextCheckpoints: [],
    }), null)

    const db = getDb()
    db.transaction(() => {
      const rows = db.prepare(`SELECT digest, bytes FROM ${SESSION_TEXT_BLOBS_TABLE}`).all() as { digest: string; bytes: Buffer }[]
      expect(rows.length).toBe(4)
      for (const row of rows) {
        const compressed = compressTextBlobZstd(row.bytes)
        expect(compressed.length).toBeLessThan(row.bytes.length / 2)
        db.prepare(`UPDATE ${SESSION_TEXT_BLOBS_TABLE} SET encoding = ?, bytes = ? WHERE digest = ?`)
          .run(TEXT_BLOB_ENCODING_ZSTD, compressed, row.digest)
      }
    })()

    const spy = vi.spyOn(db, 'prepare')
    const page = db.transaction(() => projectRendererMessagePage(
      'lazy-tools',
      readHbsHarnessCoreSessionMessagePageInDatabase(db, { sessionId: 'lazy-tools', deferLargeToolResults: true }),
      true,
    ))()
    const blobQueries = spy.mock.calls.filter(([sql]) => sql.includes(SESSION_TEXT_BLOBS_TABLE))
    spy.mockRestore()
    expect(blobQueries).toHaveLength(0)

    const assistantCalls = page.messages.find((m) => m.id === 'a1')?.toolCalls ?? []
    expect(assistantCalls).toHaveLength(4)
    for (const [index, tool] of tools.entries()) {
      const call = assistantCalls[index]!
      expect(call.resultReadback).toBeDefined()
      expect(call.result!.length).toBeLessThan(2048)
      const firstPage = db.transaction(() => readRendererToolResultTextInDatabase(db, {
        ...call.resultReadback!,
        offset: 0,
      }))()
      expect(firstPage.text.startsWith(tool.expectedHead)).toBe(true)
    }

    expect((await storage.load('lazy-tools'))?.messages).toEqual(messages)
  })

  it('keeps bundleDigest strings inline and isolates corrupted text blobs safely', async () => {
    seedSession('guard')
    const genUiPayload = JSON.stringify({
      ok: true,
      data: { bundleDigest: 'a'.repeat(64), padding: 'x'.repeat(1000) },
    })
    const packedGenUi = packSessionTexts({
      role: 'tool',
      content: genUiPayload,
      metadata: JSON.stringify({
        harnessCoreMessageV1: {
          schemaVersion: 1,
          content: [{ type: 'text', text: genUiPayload }],
        },
      }),
    })
    expect(packedGenUi.blobs.size).toBe(0)
    expect(packedGenUi.row.content).toBe(genUiPayload)

    const longText = 'Recoverable body text for corruption isolation test. '.repeat(20)
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'guard',
      revision: 0,
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: longText }] },
        { id: 'a1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'short reply' }] },
      ],
      turns: [{
        id: 't1', status: 'completed', startedAt: 1, completedAt: 2,
        inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'],
      }],
      contextCheckpoints: [],
    }), null)

    const db = getDb()
    const digest = createHash('sha256').update(Buffer.from(longText, 'utf8')).digest('hex')
    db.prepare(`UPDATE ${SESSION_TEXT_BLOBS_TABLE} SET bytes = ? WHERE digest = ?`)
      .run(Buffer.from('X'.repeat(Buffer.byteLength(longText, 'utf8')), 'utf8'), digest)

    await expect(storage.load('guard')).rejects.toThrow()

    const rawRow = db.prepare('SELECT id, session_id AS sessionId, role, content, metadata FROM messages WHERE session_id = ? AND id = ?')
      .get('guard', 'u1') as { id: string; sessionId: string; role: string; content: string; metadata: string }
    const degraded = unpackSessionTexts(db, ['guard', 'u1'], rawRow, { degradeCorrupted: true })
    expect(degraded.content).toBe(CORRUPTED_SESSION_TEXT_PLACEHOLDER)
  })

  it('accelerates verified append-only transitions while strictly rejecting historical mutations', async () => {
    seedSession('fast-save')
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const initial: HarnessSessionSnapshot = {
      schemaVersion: 1,
      id: 'fast-save',
      revision: 0,
      createdAt: 1,
      updatedAt: 5,
      messages: [
        { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'First turn prompt. '.repeat(25) }] },
        { id: 'a1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'First turn answer. '.repeat(25) }] },
        { id: 'u2', role: 'user', createdAt: 5, content: [{ type: 'text', text: 'Run a tool.' }] },
      ],
      turns: [
        { id: 't1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'] },
        { id: 't2', status: 'running', startedAt: 5, inputMessageId: 'u2', assistantMessageId: 'a2', outputMessageIds: [] },
      ],
      contextCheckpoints: [],
    }
    await storage.save(initial, null)

    const loaded = (await storage.load('fast-save'))!
    const obsNext = decodeHarnessSessionSnapshotBoundary({
      ...loaded,
      revision: 1,
      updatedAt: 6,
      turns: [
        loaded.turns[0]!,
        { ...loaded.turns[1]!, pendingAssistant: { id: 'p1', role: 'assistant', createdAt: 6, content: [{ type: 'text', text: 'working...' }] } },
      ],
    }, loaded)
    expect(readVerifiedHarnessSnapshotTransition(loaded, obsNext)).toEqual([1])
    await storage.save(obsNext, 0)

    const callNext = decodeHarnessSessionSnapshotBoundary({
      ...obsNext,
      revision: 2,
      updatedAt: 7,
      messages: [
        ...obsNext.messages,
        { id: 'call-msg', role: 'assistant', createdAt: 7, content: [], toolCalls: [{ id: 'c1', name: 'read', arguments: {}, argumentsJson: '{}' }] },
      ],
      turns: [
        obsNext.turns[0]!,
        { ...obsNext.turns[1]!, outputMessageIds: ['call-msg'] },
      ],
    }, obsNext)
    expect(readVerifiedHarnessSnapshotTransition(obsNext, callNext)).toEqual([1])
    await storage.save(callNext, 1)

    const resultNext = decodeHarnessSessionSnapshotBoundary({
      ...callNext,
      revision: 3,
      updatedAt: 8,
      messages: [
        ...callNext.messages,
        { id: 'res-msg', role: 'tool', createdAt: 8, content: [{ type: 'text', text: 'Tool result body. '.repeat(30) }], toolResult: { callId: 'c1', toolName: 'read', status: 'completed', isError: false } },
      ],
      turns: [
        callNext.turns[0]!,
        { ...callNext.turns[1]!, outputMessageIds: ['call-msg', 'res-msg'] },
      ],
    }, callNext)
    expect(readVerifiedHarnessSnapshotTransition(callNext, resultNext)).toEqual([1])
    await storage.save(resultNext, 2)

    const mutatedMsg = {
      ...resultNext,
      revision: 4,
      updatedAt: 9,
      messages: [
        { ...resultNext.messages[0]!, content: [{ type: 'text' as const, text: 'TAMPERED' }] },
        ...resultNext.messages.slice(1),
      ],
    }
    const decodedMutatedMsg = decodeHarnessSessionSnapshotBoundary(mutatedMsg, resultNext)
    expect(readVerifiedHarnessSnapshotTransition(resultNext, decodedMutatedMsg)).toBeUndefined()
    await expect(storage.save(mutatedMsg, 3)).rejects.toThrow('append-only')

    const mutatedTurn = {
      ...resultNext,
      revision: 4,
      updatedAt: 9,
      turns: [
        { ...resultNext.turns[0]!, completedAt: 999 },
        resultNext.turns[1]!,
      ],
    }
    const decodedMutatedTurn = decodeHarnessSessionSnapshotBoundary(mutatedTurn, resultNext)
    expect(readVerifiedHarnessSnapshotTransition(resultNext, decodedMutatedTurn)).toBeUndefined()
    await expect(storage.save(mutatedTurn, 3)).rejects.toThrow('Terminal Harness turns are immutable')

    const db = getDb()
    const u1Digest = createHash('sha256').update(Buffer.from('First turn prompt. '.repeat(25), 'utf8')).digest('hex')
    db.prepare(`UPDATE ${SESSION_TEXT_BLOBS_TABLE} SET bytes = ? WHERE digest = ?`)
      .run(Buffer.from('Z'.repeat(Buffer.byteLength('First turn prompt. '.repeat(25), 'utf8')), 'utf8'), u1Digest)
    await expect(storage.load('fast-save')).rejects.toThrow()
  })

  it('revalidates cached inline file attachments against current session history', () => {
    seedSession('file-att-session')
    const db = getDb()
    const source = { messageId: 'message', attachmentIndex: 0 }
    const cache = new SessionFileAttachmentCache()
    const encodeRow = (text: string) => encodeHarnessMessageToHbsDbMessage('file-att-session', {
      id: source.messageId,
      role: 'user',
      createdAt: 1,
      content: [{ type: 'text', text: 'original' }],
      metadata: {
        [HBS_USER_FILE_ATTACHMENTS_METADATA_KEY]: createHbsUserFileAttachmentsMetadata(source.messageId, [
          { type: 'file', name: 'a.csv', content: Buffer.from(text).toString('base64') },
        ])!,
      },
    })
    const insert = db.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, metadata, is_complete)
      VALUES (?, ?, ?, ?, ?, 1, ?, 1)
    `)
    const updateMeta = db.prepare('UPDATE messages SET metadata = ? WHERE session_id = ? AND id = ?')
    const read = () => Buffer.from(
      readSessionFileAttachment('file-att-session', source, cache).content,
      'base64',
    ).toString()

    const first = encodeRow('first')
    insert.run(first.id, first.sessionId, first.role, first.content, first.timestamp, first.metadata)
    expect(read()).toBe('first')
    expect(read()).toBe('first')

    updateMeta.run('{}', 'file-att-session', source.messageId)
    expect(read).toThrow()

    const changed = encodeRow('changed')
    updateMeta.run(changed.metadata, 'file-att-session', source.messageId)
    expect(read()).toBe('changed')
    expect(() => readSessionFileAttachment('file-att-session', { ...source, attachmentIndex: 1 }, cache)).toThrow()
    expect(read()).toBe('changed')

    db.prepare('DELETE FROM messages WHERE session_id = ? AND id = ?').run('file-att-session', source.messageId)
    expect(read).toThrow()
  })
})

describe('session image CAS storage and history text encoding', () => {
  it('collects cached thumbnails only with the last reference to the original bytes', () => {
    const db = new Database(':memory:')
    try {
      db.exec("CREATE TABLE messages(session_id TEXT,id TEXT,PRIMARY KEY(session_id,id)); INSERT INTO messages VALUES ('s','a'),('s','b')")
      ensureSessionImageSchema(db)
      db.exec(`INSERT INTO session_image_blobs VALUES ('digest', X'01');
        INSERT INTO session_image_thumbnails VALUES ('digest','recipe','checksum',X'02');
        INSERT INTO message_image_refs VALUES ('s','a','digest'),('s','b','digest');`)
      const count = db.prepare('SELECT count(*) FROM session_image_thumbnails').pluck()
      db.exec("DELETE FROM messages WHERE id='a'")
      expect(count.get()).toBe(1)
      db.exec("DELETE FROM messages WHERE id='b'")
      expect(count.get()).toBe(0)
    } finally {
      db.close()
    }
  })

  it('round-trips Core image envelopes with sibling metadata and verifies bytes again after equal-length corruption', () => {
    const db = new Database(':memory:')
    try {
      db.exec("CREATE TABLE messages(session_id TEXT,id TEXT,PRIMARY KEY(session_id,id)); INSERT INTO messages VALUES ('s','m');")
      ensureSessionImageSchema(db)
      const part = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }
      const row = {
        metadata: JSON.stringify({
          hbsUserTurnV1: { id: 'm' },
          harnessCoreMessageV1: { schemaVersion: 1, content: [part] },
          harnessNestedToolV1: { key: 'value' },
        }),
        attachments: JSON.stringify([{ type: 'image', name: 'a', content: part.source.data }]),
      }
      const packed = packSessionImages(row)
      expect(packed.blobs.size).toBe(1)
      const save = db.transaction(() => retainSessionImages(db, ['s', 'm'], packed.blobs))
      save()
      expect(unpackSessionImages(db, ['s', 'm'], packed.row)).toEqual(row)
      const query = vi.spyOn(db, 'prepare')
      save()
      expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT bytes ='))).toEqual([])
      const verify = db.transaction((id: string) => new SessionImageVerification(db).project(db, ['s', id], packed.row))
      verify('m')
      expect(() => verify('unrelated')).toThrow('session_image_blob_invalid')
      expect(() => db.transaction(() => {
        db.prepare('UPDATE session_image_blobs SET bytes=?').run(Buffer.from('HELLO'))
        verify('m')
      })()).toThrow('session_image_blob_invalid')
      verify('m')
      db.prepare('UPDATE session_image_blobs SET bytes=?').run(Buffer.from('HELLO'))
      expect(() => verify('m')).toThrow('session_image_blob_invalid')
      expect(save).toThrow('session_image_digest_mismatch')
      query.mockRestore()
    } finally {
      db.close()
    }
  })

  it.each(['UTF-8', 'UTF-16le', 'UTF-16be'])('preserves native SQLite history values in %s databases', encoding => {
    const db = new Database(':memory:')
    try {
      db.pragma(`encoding='${encoding}'`)
      db.exec('CREATE TABLE messages (content)')
      db.prepare('INSERT INTO messages VALUES (?)').run('中文\0😀 e\u0301')
      const modes: boolean[] = []
      const read = () => db.transaction(() => readHistoryTextRows(db, ['content'], bytes => {
        modes.push(bytes)
        return db.prepare(`SELECT ${historyTextColumn('content', bytes)} AS content FROM messages ORDER BY rowid`).iterate()
      }))()
      expect(read()).toEqual([{ content: '中文\0😀 e\u0301' }])
      expect(modes).toEqual(encoding === 'UTF-8' ? [true] : [false])
      db.exec("INSERT INTO messages VALUES (CAST(x'ff80' AS TEXT)), (NULL), (123), (x'6869')")
      expect(read()).toEqual(db.prepare('SELECT content FROM messages ORDER BY rowid').all())
      expect(db.inTransaction).toBe(false)
    } finally {
      db.close()
    }
  })
})

describe('session cold zstd compression and background scheduling', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-cold-text-compression-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  function seedColdBlobTable(db: Database.Database): void {
    const bytes = Buffer.from('Compressible text.'.repeat(200))
    db.exec('CREATE TABLE session_text_blobs(digest TEXT PRIMARY KEY, raw_byte_length INTEGER, encoding INTEGER, bytes BLOB)')
    db.prepare('INSERT INTO session_text_blobs VALUES (?, ?, 0, ?)').run(
      createHash('sha256').update(bytes).digest('hex'),
      bytes.length,
      bytes,
    )
  }

  it('compresses only cold compressible blobs with zstd and skips active, running, and incompressible blobs', async () => {
    const now = 10_000_000
    const coldUpdatedAt = now - 30 * 60 * 1000
    const hotUpdatedAt = now - 60 * 1000
    seedSession('cold-session', coldUpdatedAt)
    seedSession('hot-session', hotUpdatedAt)
    seedSession('running-session', coldUpdatedAt)

    const coldCompressible = 'Cold historical assistant log line that repeats heavily. '.repeat(200)
    const hotCompressible = 'Hot recent assistant reply that must remain raw for now. '.repeat(200)
    const runningCompressible = 'Running turn output that must stay uncompressed while active. '.repeat(200)
    const rawRand = randomBytes(2048)
    const incompressible = Array.from(rawRand, (byte) => String.fromCharCode(byte & 0x7f)).join('')
    const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const saveSimple = async (
      sessionId: string,
      updatedAt: number,
      messages: HarnessMessage[],
      status: 'completed' | 'running' = 'completed',
    ) => {
      await storage.save(decodeHarnessSessionSnapshot({
        schemaVersion: 1,
        id: sessionId,
        revision: 0,
        createdAt: updatedAt,
        updatedAt,
        messages,
        turns: [{
          id: `turn-${sessionId}`,
          status,
          startedAt: updatedAt,
          ...(status === 'completed' ? { completedAt: updatedAt + 1, assistantMessageId: messages.at(-1)!.id } : {}),
          inputMessageId: messages[0]!.id,
          outputMessageIds: messages.slice(1).map((m) => m.id),
        }],
        contextCheckpoints: [],
      }), null)
      getDb().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(updatedAt, sessionId)
    }

    await saveSimple('cold-session', coldUpdatedAt, [
      { id: 'u-cold', role: 'user', createdAt: coldUpdatedAt, content: [{ type: 'text', text: incompressible }] },
      { id: 'a-cold', role: 'assistant', createdAt: coldUpdatedAt + 1, content: [{ type: 'text', text: coldCompressible }] },
    ])
    await saveSimple('hot-session', hotUpdatedAt, [
      { id: 'u-hot', role: 'user', createdAt: hotUpdatedAt, content: [{ type: 'text', text: 'hi' }] },
      { id: 'a-hot', role: 'assistant', createdAt: hotUpdatedAt + 1, content: [{ type: 'text', text: hotCompressible }] },
    ])
    await saveSimple('running-session', coldUpdatedAt, [
      { id: 'u-run', role: 'user', createdAt: coldUpdatedAt, content: [{ type: 'text', text: runningCompressible }] },
    ], 'running')

    const db = getDb()
    expect(hasColdCompressibleSessionTextBlobs(db, { nowMs: now })).toBe(true)

    while (compressColdSessionTextBlobBatch(db, { nowMs: now, batchLimit: 2 })) {
      // Drain cold compression batches.
    }

    expect(hasColdCompressibleSessionTextBlobs(db, { nowMs: now })).toBe(false)

    const blobStats = db.prepare(`
      SELECT digest, encoding, raw_byte_length AS rawBytes, octet_length(bytes) AS storedBytes
      FROM ${SESSION_TEXT_BLOBS_TABLE}
    `).all() as { digest: string; encoding: number; rawBytes: number; storedBytes: number }[]
    expect(blobStats).toHaveLength(4)

    const byDigest = new Map(blobStats.map((b) => [b.digest, b]))
    expect(byDigest.get(sha(coldCompressible))?.encoding).toBe(TEXT_BLOB_ENCODING_ZSTD)
    expect(byDigest.get(sha(coldCompressible))!.storedBytes).toBeLessThan(byDigest.get(sha(coldCompressible))!.rawBytes / 5)
    expect(byDigest.get(sha(hotCompressible))?.encoding).toBe(TEXT_BLOB_ENCODING_RAW)
    expect(byDigest.get(sha(runningCompressible))?.encoding).toBe(TEXT_BLOB_ENCODING_RAW)
    expect(byDigest.get(sha(incompressible))?.encoding).toBe(TEXT_BLOB_ENCODING_RAW)
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_COMPRESSION_SKIP_TABLE}`).pluck().get()).toBe(1)

    expect((await storage.load('cold-session'))?.messages[0]?.content).toEqual([{ type: 'text', text: incompressible }])
    expect((await storage.load('cold-session'))?.messages[1]?.content).toEqual([{ type: 'text', text: coldCompressible }])
    expect((await storage.load('hot-session'))?.messages[1]?.content).toEqual([{ type: 'text', text: hotCompressible }])

    deleteCoreSession('cold-session')
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_COMPRESSION_SKIP_TABLE}`).pluck().get()).toBe(0)
    expect(db.prepare(`SELECT count(*) FROM ${SESSION_TEXT_BLOBS_TABLE}`).pluck().get()).toBe(2)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('drains cold zstd compression through the maintenance step', async () => {
    const oldTime = Date.now() - 60 * 60 * 1000
    seedSession('maint-1', oldTime)
    const body = 'Maintenance worker cold text compression payload. '.repeat(120)
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'maint-1',
      revision: 0,
      createdAt: oldTime,
      updatedAt: oldTime + 1,
      messages: [
        { id: 'u1', role: 'user', createdAt: oldTime, content: [{ type: 'text', text: 'summarize' }] },
        { id: 'a1', role: 'assistant', createdAt: oldTime + 1, content: [{ type: 'text', text: body }] },
      ],
      turns: [{
        id: 't1',
        status: 'completed',
        startedAt: oldTime,
        completedAt: oldTime + 1,
        inputMessageId: 'u1',
        assistantMessageId: 'a1',
        outputMessageIds: ['a1'],
      }],
      contextCheckpoints: [],
    }), null)

    const db = getDb()
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldTime, 'maint-1')

    const step = createSessionCompressionStep(db)
    expect(step).toBeDefined()
    let ticks = 0
    while (step!() !== 'done') {
      ticks += 1
      expect(ticks).toBeLessThan(20)
    }

    expect(createSessionCompressionStep(db)).toBeUndefined()
    expect(db.prepare(`SELECT encoding FROM ${SESSION_TEXT_BLOBS_TABLE}`).pluck().all()).toEqual([TEXT_BLOB_ENCODING_ZSTD])
    expect((await storage.load('maint-1'))?.messages[1]?.content).toEqual([{ type: 'text', text: body }])
  })

  it('maintains a private in-memory database on its owner connection', async () => {
    const db = new Database(':memory:')
    seedColdBlobTable(db)
    const stop = scheduleSessionCompression(db)
    try {
      await vi.waitFor(() => expect(db.prepare('SELECT encoding FROM session_text_blobs').pluck().get()).toBe(TEXT_BLOB_ENCODING_ZSTD))
    } finally {
      await stop()
      db.close()
    }
  })

  it('rechecks a previously empty profile without a restart and cancels the next pass on close', async () => {
    vi.useFakeTimers()
    const db = new Database(':memory:')
    const stop = scheduleSessionCompression(db)
    try {
      await vi.advanceTimersByTimeAsync(1)
      seedColdBlobTable(db)
      expect(db.prepare('SELECT encoding FROM session_text_blobs').pluck().get()).toBe(0)
      await vi.advanceTimersByTimeAsync(DEFAULT_COLD_TEXT_AGE_MS)
      expect(db.prepare('SELECT encoding FROM session_text_blobs').pluck().get()).toBe(TEXT_BLOB_ENCODING_ZSTD)
      await stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await stop()
      db.close()
      vi.useRealTimers()
    }
  })

  it('joins a source-mode maintenance worker with an outstanding grant before the store is moved', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const dir = await mkdtemp(path.join(parent, 'compression-worker-close-'))
    const db = new Database(path.join(dir, 'text.db'))
    seedColdBlobTable(db)
    const stop = scheduleSessionCompression(db)
    const post = Worker.prototype.postMessage
    let onStopped!: () => void
    const stopped = new Promise<void>(resolve => { onStopped = resolve })
    let granted: Worker | undefined
    const observed = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message, ...rest) {
      const result = post.call(this, message, ...rest)
      if (message?.type === 'step' && !granted) {
        granted = this
        void Promise.resolve(stop()).then(onStopped)
      }
      return result
    })
    try {
      await stopped
      expect(granted?.threadId).toBe(-1)
      db.close()
      await rename(db.name, db.name + '.moved')
    } finally {
      observed.mockRestore()
      await stop()
      if (db.open) db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

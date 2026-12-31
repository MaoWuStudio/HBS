// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { build } from 'esbuild'
import {
  HARNESS_NESTED_TOOL_METADATA_KEY,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import {
  mergeSessionCacheUsageSummaries,
  summarizeSessionCacheUsage,
} from '@shared/chat/sessionCacheUsage'
import type { ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('./app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import * as encoder from '../providers/assets/sharp-runtime'
import { encodeFixture, fixtureMetadata } from '../providers/assets/test-support/image-fixtures.mts'
import { closeDatabase, createSession, getDb, getMessagePageReadFromDatabase } from './database/app-database'
import { paginateRendererMessages, projectDecodedCoreTranscriptForRenderer } from './database/harness-core-message-renderer-projection'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from './database/harness-session-transcript-owner'
import {
  createHbsHarnessCoreAssistantMetadata,
  createHbsHarnessCoreUserMetadata,
} from './database/hbs-harness-core-presentation'
import { createHbsHarnessCoreSessionBranchThrough } from './database/hbs-harness-core-session-branch'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './database/hbs-harness-core-session-profile'
import { projectDecodedHarnessTranscriptToHbsDbMessages } from './database/hbs-harness-message-codec'
import { HbsHarnessStorage } from './database/hbs-harness-storage'
import { appendLegacySessionHistoryForTest } from './database/test-support/legacy-session-history-test-fixtures'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY } from './database/session-branch-plain-projection'
import {
  compressTextBlobZstd,
  SESSION_TEXT_BLOBS_TABLE,
  TEXT_BLOB_ENCODING_ZSTD,
} from './database/session-text-storage'
import {
  createRendererHistoryWorkerReader,
  readRendererHistoryInDatabase,
  type HistoryRead,
} from './renderer-history-read-model'
import { rendererHistoryReader } from './renderer-history-reader'
import { projectRendererMessagePage } from './renderer-message-page-read-model'
import { captureToolResultWitness, currentToolResultWitness } from './renderer-tool-result-pages'
import { OpenToolResultTexts, readRendererToolResultTextInDatabase } from './renderer-tool-result-readback'
import type * as Reader from './renderer-tool-result-reader'
import { closeToolResultReader, readOpenToolResult, releaseOpenToolResult } from './renderer-tool-result-reader'
import { hashRendererToolResult } from './renderer-tool-result-text'
import { readSessionCacheUsageInDatabase } from './session-cache-usage-read-model'
import { readSessionImageInDatabase, storeSessionImageThumbnail } from './session-image-preview-read-model'
import { describeSessionImageBatch, describeSessionImages, openSessionImage } from './session-image-preview-reader'
import { readSessionNavigationOutlineInDatabase } from './session-navigation-outline-read-model'

function setupArtifactStorageRoot(prefix: string): void {
  const parent = path.resolve('.tmp/test-artifacts')
  mkdirSync(parent, { recursive: true })
  storageRoot.value = mkdtempSync(path.join(parent, prefix))
}

async function teardownArtifactStorageRoot(): Promise<void> {
  await closeDatabase()
  if (storageRoot.value) rmSync(storageRoot.value, { recursive: true, force: true })
  storageRoot.value = ''
}

async function seedProfiledCoreSession(
  sessionId: string,
  snapshot: Omit<HarnessSessionSnapshot, 'schemaVersion' | 'id' | 'revision'>,
  title = sessionId,
): Promise<void> {
  createSession({
    id: sessionId,
    title,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.createdAt,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
  await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
    schemaVersion: 1,
    id: sessionId,
    revision: 0,
    ...snapshot,
  }, null)
}

describe('renderer off-main history reader and packaged workers', () => {
  beforeEach(() => setupArtifactStorageRoot('renderer-history-'))
  afterEach(() => teardownArtifactStorageRoot())

  it('reads identical pages, outlines, session index and usage off Main and shuts down before database replacement', async () => {
    const sessionId = 'cold'
    createSession({ id: sessionId, title: 'Cold', createdAt: 1, updatedAt: 2, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const output = '压缩正文 · '.repeat(32768)
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 2,
      messages: [
        { id: 'u', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'Analysis' }] },
        { id: 'a', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: output }] },
      ], turns: [], contextCheckpoints: [],
    }, null)
    const db = getDb()
    const blobs = db.prepare('SELECT bytes, digest FROM ' + SESSION_TEXT_BLOBS_TABLE).all() as { bytes: Buffer; digest: string }[]
    expect(blobs.length).toBeGreaterThan(0)
    for (const blob of blobs) {
      db.prepare('UPDATE ' + SESSION_TEXT_BLOBS_TABLE + ' SET encoding=?, bytes=? WHERE digest=?')
        .run(TEXT_BLOB_ENCODING_ZSTD, compressTextBlobZstd(blob.bytes), blob.digest)
    }
    const inputs: HistoryRead[] = [
      { page: { sessionId, aroundMessageId: 'a', limit: 1 } }, { outline: sessionId },
      { index: true }, { cacheUsage: { sessionId } }, { cacheUsage: { sessionId, beforeMessageId: 'a' } },
      { indexPage: {} }, { search: { query: '缩正文', sessionIds: [sessionId] } },
    ]
    const prepare = vi.spyOn(db, 'prepare')
    const expected = inputs.map(input => readRendererHistoryInDatabase(db, input))
    expect(prepare.mock.calls.length).toBeGreaterThan(0)
    expect(expected[0]).toMatchObject({ messages: [{ id: 'a', content: output }] })
    expect(expected[1]).toMatchObject({ turns: [{ id: 'u', replyMessageId: 'a' }] })
    expect(expected[2]).toMatchObject([{ id: sessionId, title: 'Cold' }])
    expect(expected[3]).toMatchObject({ sessionId, hasAssistantMessage: true })
    expect(expected[5]).toMatchObject({ sessions: [{ id: sessionId }], nextCursor: null })
    expect(expected[6]).toMatchObject({ hits: [{ sessionId, messageId: 'a', excerpt: expect.stringContaining('缩正文') }] })
    const connection = new Database(db.name, { readonly: true })
    try {
      const read = createRendererHistoryWorkerReader(connection)
      const request = { page: { sessionId, limit: 1, deferLargeToolResults: true } }
      const first = read(request)
      expect(read(request)).toBe(first)
      expect(read({ page: { ...request.page, beforeMessageId: 'a' } })).toMatchObject({ messages: [{ id: 'u' }] })
      const latest = read(request)
      db.prepare('UPDATE sessions SET title=? WHERE id=?').run('Changed', sessionId)
      expect(read(request)).not.toBe(latest)
      db.prepare('UPDATE sessions SET title=? WHERE id=?').run('Cold', sessionId)
    } finally { connection.close() }
    prepare.mockClear()
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    try {
      expect(await Promise.all(inputs.map(input => rendererHistoryReader.read(db, input)))).toEqual(expected)
      expect(prepare).not.toHaveBeenCalled()
      expect(ticks).toBeGreaterThan(0)
    } finally { clearInterval(timer); prepare.mockRestore() }
    const pending = Promise.all(inputs.map(input => rendererHistoryReader.read(db, input)))
    const closing = closeDatabase()
    await expect(pending).rejects.toThrow('closed')
    await closing
    expect(db.open).toBe(false)
  })

  const workerEntries = ['session-image-preview-worker', 'renderer-history-worker']
  async function checkWorker(entry: string, extension: string) {
    const guard = path.join(storageRoot.value, 'without-electron.cjs')
    writeFileSync(guard, "require('node:module').registerHooks({resolve(specifier, context, next) { if (specifier === 'electron') throw Error('Electron imported in read worker'); return next(specifier, context) }})")
    const worker = new Worker(path.join(storageRoot.value, entry + extension), { workerData: getDb().name, execArgv: ['--require', guard] })
    try {
      const reply = once(worker, 'message')
      const history = entry === 'renderer-history-worker'
      worker.postMessage({ id: 1, input: history ? { outline: 'empty' } : { sessionId: 'empty', messageId: 'no-image' } })
      expect((await reply)[0]).toEqual({ id: 1, result: history ? { sessionId: 'empty', historyRevision: 0, turns: [] } : [] })
    } finally { await worker.terminate() }
  }

  it.each(['esm', 'cjs'] as const)('starts both %s worker artifacts against the supplied database', async format => {
    createSession({ id: 'empty', title: 'Empty', createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const entries = Object.fromEntries(workerEntries.map(entry => [entry, path.resolve('electron/services/persistence', entry + '.ts')]))
    if (format === 'esm') {
      await build({ entryPoints: entries, outdir: storageRoot.value, outExtension: { '.js': '.mjs' },
        bundle: true, platform: 'node', format, packages: 'external', tsconfig: path.resolve('tsconfig.json'),
        banner: { js: "import {createRequire as __hbsCreateRequire} from 'node:module'; import {fileURLToPath as __hbsFileURLToPath} from 'node:url'; import {dirname as __hbsDirname} from 'node:path'; const require = __hbsCreateRequire(import.meta.url); const __filename = __hbsFileURLToPath(import.meta.url); const __dirname = __hbsDirname(__filename);" },
      })
    } else {
      const vite = await import('vite')
      await vite.build({ configFile: false, logLevel: 'error',
        resolve: { alias: { '@shared': path.resolve('shared'), '@hongbaoshu/harness-core': path.resolve('packages/harness-core/src/index.ts') } },
        build: { ssr: true, target: 'node22', outDir: storageRoot.value, emptyOutDir: false,
          rolldownOptions: { input: entries, external: ['electron', 'better-sqlite3', 'sharp', 'esbuild'], output: { format, entryFileNames: '[name].js' } } },
      })
    }
    for (const entry of workerEntries) await checkWorker(entry, format === 'esm' ? '.mjs' : '.js')
  })

  it('keeps a multi-turn live voice call intact as one visual unit in both database and core_v1 page reads', async () => {
    const sessionId = 'voice-call-page'
    const normalMessages: HarnessMessage[] = Array.from({ length: 20 }, (_, i) => ({
      id: `n-${i}`,
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      createdAt: i + 1,
      content: [{ type: 'text' as const, text: `Normal message ${i}` }],
    }))
    const voiceMessages: HarnessMessage[] = Array.from({ length: 132 }, (_, i) => ({
      id: `v-${i}`,
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      createdAt: 100 + i,
      content: [{ type: 'text' as const, text: `Voice turn ${i}` }],
      metadata: {
        hbsLiveVoiceCallTurnV1: {
          schemaVersion: 1,
          callId: 'live-call-66-turns',
          turnIndex: Math.floor(i / 2),
          startedAt: 100,
        },
      },
    }))
    await seedProfiledCoreSession(sessionId, {
      createdAt: 1,
      updatedAt: 300,
      messages: [...normalMessages, ...voiceMessages],
      turns: [],
      contextCheckpoints: [],
    }, 'Voice Page')

    const db = getDb()
    const dbPage = getMessagePageReadFromDatabase(db, { sessionId, limit: 64 }, 'visible')
    expect(dbPage.page.hasMore).toBe(false)
    expect(dbPage.page.messages).toHaveLength(152)
    expect(dbPage.page.messages[0]?.id).toBe('n-0')
    expect(dbPage.page.messages.at(-1)?.id).toBe('v-131')

    const readerPage = readRendererHistoryInDatabase(db, { page: { sessionId, limit: 64 } }) as { messages: Array<{ id: string }>; hasMore: boolean }
    expect(readerPage.hasMore).toBe(false)
    expect(readerPage.messages).toHaveLength(152)
    expect(readerPage.messages[0]?.id).toBe('n-0')
    expect(readerPage.messages.at(-1)?.id).toBe('v-131')

    const corePage = paginateRendererMessages({ messages: dbPage.page.messages, limit: 64, historyRevision: 1 })
    expect(corePage.hasMore).toBe(false)
    expect(corePage.messages).toHaveLength(152)
    expect(corePage.messages[0]?.id).toBe('n-0')
    expect(corePage.messages.at(-1)?.id).toBe('v-131')
  })

  it('keeps long multi-step assistant turns intact across latest, anchored, and projected page boundaries', async () => {
    const sessionId = 'turn-atomic-long-reply'
    const earlyMessages: HarnessMessage[] = Array.from({ length: 10 }, (_, i) => ({
      id: `early-${i}`,
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      createdAt: i + 1,
      content: [{ type: 'text' as const, text: `Early ${i}` }],
    }))
    const longTurnUser: HarnessMessage = {
      id: 'long-turn-user',
      role: 'user',
      createdAt: 100,
      content: [{ type: 'text', text: 'Run all 90 steps' }],
    }
    const longTurnAssistants: HarnessMessage[] = Array.from({ length: 90 }, (_, i) => ({
      id: `long-turn-a-${i}`,
      role: 'assistant',
      createdAt: 101 + i,
      content: [{ type: 'text', text: `Step ${i}` }],
    }))
    const finalTurnUser: HarnessMessage = {
      id: 'final-user',
      role: 'user',
      createdAt: 300,
      content: [{ type: 'text', text: 'Follow up' }],
    }
    const finalTurnAssistant: HarnessMessage = {
      id: 'final-assistant',
      role: 'assistant',
      createdAt: 301,
      content: [{ type: 'text', text: 'Done' }],
    }
    await seedProfiledCoreSession(sessionId, {
      createdAt: 1,
      updatedAt: 305,
      messages: [...earlyMessages, longTurnUser, ...longTurnAssistants, finalTurnUser, finalTurnAssistant],
      turns: [],
      contextCheckpoints: [],
    }, 'Turn Atomic')

    const db = getDb()
    // Latest 64 rows start mid-way through longTurnAssistants; boundary extends back to long-turn-user
    const latest = getMessagePageReadFromDatabase(db, { sessionId, limit: 64 }, 'visible')
    expect(latest.page.hasMore).toBe(true)
    expect(latest.page.messages[0]?.id).toBe('long-turn-user')
    expect(latest.page.messages.at(-1)?.id).toBe('final-assistant')
    expect(latest.page.messages).toHaveLength(93)

    // Anchored around middle of long turn extends both head (to long-turn-user) and tail (through long-turn-a-89)
    const around = getMessagePageReadFromDatabase(db, { sessionId, aroundMessageId: 'long-turn-a-45', limit: 64 }, 'visible')
    expect(around.page.messages[0]?.id).toBe('long-turn-user')
    expect(around.page.messages.some(m => m.id === 'long-turn-a-89')).toBe(true)

    // Forward after early-9 starts at long-turn-user and includes all 90 assistants without slicing mid-turn
    const after = getMessagePageReadFromDatabase(db, { sessionId, afterMessageId: 'early-9', limit: 64 }, 'visible')
    expect(after.page.messages[0]?.id).toBe('long-turn-user')
    expect(after.page.messages.at(-1)?.id).toBe('long-turn-a-89')
    expect(after.page.messages).toHaveLength(91)
    expect(after.page.hasNewer).toBe(true)

    // Small targeted limit: 1 read stays exact without expanding the turn
    const single = getMessagePageReadFromDatabase(db, { sessionId, aroundMessageId: 'long-turn-a-45', limit: 1 }, 'visible')
    expect(single.page.messages.map(m => m.id)).toEqual(['long-turn-a-45'])

    // Projected paginateRendererMessages also keeps long turn atomic
    const allVisible = [
      ...getMessagePageReadFromDatabase(db, { sessionId, beforeMessageId: 'long-turn-user', limit: 64 }, 'visible').page.messages,
      ...latest.page.messages,
    ]
    const projected = paginateRendererMessages({ messages: allVisible, limit: 64, historyRevision: 1 })
    expect(projected.hasMore).toBe(true)
    expect(projected.messages[0]?.id).toBe('long-turn-user')
    expect(projected.messages).toHaveLength(93)
  })
})

describe('session image preview reader and thumbnail cache', () => {
  beforeEach(() => setupArtifactStorageRoot('session-image-preview-'))
  afterEach(() => teardownArtifactStorageRoot())

  it('describes the visible tool owner, serves verified CAS bytes off Main and scales only the preview', async () => {
    const sessionId = 'media'
    const bytes = await encodeFixture({ create: { width: 1800, height: 900, channels: 3, background: 'blue' } })
    const digest = createHash('sha256').update(bytes).digest('hex')
    const image = { type: 'image' as const, name: 'image.png', source: { type: 'base64' as const, mediaType: 'image/png', data: bytes.toString('base64') } }
    const call = { id: 'view', name: 'view_image', arguments: {}, argumentsJson: '{}' }
    await seedProfiledCoreSession(sessionId, {
      createdAt: 1, updatedAt: 4,
      messages: [
        { id: 'question', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'View it' }] },
        { id: 'action', role: 'assistant', createdAt: 2, content: [], toolCalls: [call] },
        { id: 'receipt', role: 'tool', createdAt: 3, toolResult: { callId: 'view', toolName: 'view_image', status: 'completed', isError: false }, content: [image] },
        { id: 'finish', role: 'assistant', createdAt: 4, content: [{ type: 'text', text: 'Viewed' }] },
      ],
      turns: [{ id: 'turn', status: 'completed', startedAt: 1, completedAt: 4, inputMessageId: 'question', assistantMessageId: 'finish', outputMessageIds: ['action', 'receipt', 'finish'] }],
      contextCheckpoints: [],
    }, 'Media')
    const db = getDb()
    const spy = vi.spyOn(db, 'prepare')
    const descriptors = await describeSessionImages(db, sessionId, 'action')
    expect(await describeSessionImageBatch(db, { sessionId, messageIds: ['question', 'action', 'finish'] })).toEqual([[], descriptors, []])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    expect(descriptors).toEqual([{ index: 0, name: 'image.png', digest, byteLength: bytes.length, mimeType: 'image/png', width: 1800, height: 900 }])
    expect(await openSessionImage(db, sessionId, 'finish', digest, 'original')).toBeNull()
    expect(await openSessionImage(db, sessionId, 'question', digest, 'thumbnail')).toBeNull()
    const original = await openSessionImage(db, sessionId, 'action', digest, 'original')
    expect(Buffer.from(await original!.arrayBuffer())).toEqual(bytes)
    const editPage = await rendererHistoryReader.read(db, { page: { sessionId, aroundMessageId: 'action', limit: 1, includeAssistantImageContent: true } })
    expect(editPage).toMatchObject({ messages: [{ id: 'action', attachments: [{ content: bytes.toString('base64') }] }] })
    const thumbnail = await openSessionImage(db, sessionId, 'action', digest, 'thumbnail')
    expect(await fixtureMetadata(Buffer.from(await thumbnail!.arrayBuffer()))).toMatchObject({ width: 640, height: 320, format: 'webp' })
    const transform = vi.spyOn(encoder, 'transformImageWithSharp')
    try {
      const hit = await readSessionImageInDatabase(db, { sessionId, messageId: 'action', target: { digest, variant: 'thumbnail' } })
      expect(hit).toBeInstanceOf(Blob)
      expect(transform).not.toHaveBeenCalled()
    } finally { transform.mockRestore() }
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: sessionId, throughMessageId: 'finish', targetSession: { id: 'fork', title: 'Fork', createdAt: 5, updatedAt: 5 } })
    expect(await describeSessionImages(db, 'fork', 'action')).toEqual(descriptors)
    expect(Buffer.from(await (await openSessionImage(db, 'fork', 'action', digest, 'original'))!.arrayBuffer())).toEqual(bytes)
    db.prepare('UPDATE session_image_blobs SET bytes = ? WHERE digest = ?').run(Buffer.from('damaged'), digest)
    expect(await openSessionImage(db, sessionId, 'action', digest, 'thumbnail')).toBeNull()
    await closeDatabase()
    const reopened = getDb()
    reopened.prepare('UPDATE session_image_blobs SET bytes = ? WHERE digest = ?').run(bytes, digest)
    reopened.prepare("UPDATE session_image_thumbnails SET bytes = X'00' WHERE digest = ?").run(digest)
    const regenerated = await openSessionImage(reopened, sessionId, 'action', digest, 'thumbnail')
    expect(await regenerated!.arrayBuffer()).toEqual(await thumbnail!.arrayBuffer())
    expect(reopened.prepare('SELECT length(bytes) FROM session_image_thumbnails WHERE digest = ?').pluck().get(digest)).toBe(thumbnail!.size)
  })

  it('reuses only verified, still-owned packed images within the same read snapshot version', async () => {
    const sessionId = 'cached'
    const bytes = await encodeFixture({ create: { width: 1200, height: 800, channels: 3, background: 'gold' } })
    const digest = createHash('sha256').update(bytes).digest('hex')
    const image = { type: 'image' as const, name: 'gold.png', source: { type: 'base64' as const, mediaType: 'image/png', data: bytes.toString('base64') } }
    await seedProfiledCoreSession(sessionId, {
      createdAt: 1, updatedAt: 2,
      messages: [
        { id: 'picture', role: 'user', createdAt: 1, content: [image] },
        { id: 'reply', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'Seen' }] },
      ],
      turns: [{ id: 'turn', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'picture', assistantMessageId: 'reply', outputMessageIds: ['reply'] }],
      contextCheckpoints: [],
    }, 'Cached')
    const db = getDb()
    const queries: string[] = []
    const reader = new Database(db.name, { readonly: true, verbose: sql => queries.push(String(sql)) })
    const writer = new Database(db.name, { fileMustExist: true })
    const input = { sessionId, messageId: 'picture' }
    const thumbnail = { ...input, target: { digest, variant: 'thumbnail' as const } }
    const payloadReads = () => queries.filter(sql => /SELECT (?:substr\(b\.bytes|b\.bytes )/iu.test(sql))
    const replace = db.prepare('UPDATE session_image_blobs SET bytes = ? WHERE digest = ?')
    try {
      const descriptors = await readSessionImageInDatabase(reader, input)
      expect(descriptors).toMatchObject([{ digest, width: 1200, height: 800, byteLength: bytes.length }])
      expect(payloadReads()).toHaveLength(1)
      queries.length = 0
      expect(await readSessionImageInDatabase(reader, input)).toEqual(descriptors)
      expect(payloadReads()).toHaveLength(0)
      const preview = await readSessionImageInDatabase(reader, thumbnail, (...args) => storeSessionImageThumbnail(reader, writer, ...args))
      expect(preview).toBeInstanceOf(Blob)
      expect(payloadReads()).toHaveLength(1)
      expect(db.prepare('SELECT count(*) FROM session_image_thumbnails').pluck().get()).toBe(1)
      queries.length = 0
      expect(await readSessionImageInDatabase(reader, input)).toEqual(descriptors)
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBe(preview)
      expect(await readSessionImageInDatabase(reader, { ...thumbnail, messageId: 'reply' })).toBeNull()
      expect(payloadReads()).toHaveLength(0)
      expect(queries.some(sql => sql.includes('length(b.bytes)'))).toBe(true)
      const original = await readSessionImageInDatabase(reader, { ...input, target: { digest, variant: 'original' } })
      expect(original).toMatchObject({ size: bytes.length, type: 'image/png' })
      expect(payloadReads()).toHaveLength(1)

      const damaged = Buffer.from(bytes)
      damaged[damaged.length - 1] ^= 1
      replace.run(damaged, digest)
      await readSessionImageInDatabase(reader, input)
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBeNull()
      replace.run(bytes, digest)
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBe(preview)

      const stored = db.prepare('SELECT recipe, checksum, bytes FROM session_image_thumbnails WHERE digest=?')
        .get(digest) as { recipe: string; checksum: string; bytes: Buffer }
      writer.exec(`CREATE TEMP TRIGGER damage_source AFTER INSERT ON session_image_thumbnails
        BEGIN UPDATE session_image_blobs SET bytes = zeroblob(length(bytes)) WHERE digest = NEW.digest; END`)
      storeSessionImageThumbnail(reader, writer, digest, stored.recipe, stored.checksum, stored.bytes)
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBeNull()
      replace.run(bytes, digest)
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBe(preview)
      db.prepare('DELETE FROM message_image_refs WHERE owner=? AND slot_key=?').run(sessionId, 'picture')
      expect(await readSessionImageInDatabase(reader, thumbnail)).toBeNull()
      expect(await readSessionImageInDatabase(reader, input)).toEqual([])
    } finally {
      reader.close()
      writer.close()
    }
  })

  it('serves legacy inline images, ignores mismatched signatures, and retains animated GIF frames', async () => {
    createSession({ id: 'legacy', title: 'Old', createdAt: 1, updatedAt: 1 })
    const bytes = await encodeFixture({ create: { width: 8, height: 9, channels: 3, background: 'red' } })
    appendLegacySessionHistoryForTest('legacy', [{ sessionId: 'legacy', id: 'user', role: 'user', timestamp: 1, isComplete: true, content: 'Images',
      attachments: JSON.stringify([
        { type: 'image', name: 'bad.png', mimeType: 'image/png', content: Buffer.from('<svg></svg>').toString('base64') },
        { type: 'image', name: 'valid.png', mimeType: 'image/png', content: bytes.toString('base64') },
      ]) }])
    const digest = createHash('sha256').update(bytes).digest('hex')
    expect(await describeSessionImages(getDb(), 'legacy', 'user')).toEqual([{ index: 1, name: 'valid.png', mimeType: 'image/png', byteLength: bytes.length, digest, width: 8, height: 9 }])
    expect(Buffer.from(await (await openSessionImage(getDb(), 'legacy', 'user', digest, 'original'))!.arrayBuffer())).toEqual(bytes)
    getDb().prepare("UPDATE messages SET attachments='[]' WHERE session_id='legacy' AND id='user'").run()
    expect(await openSessionImage(getDb(), 'legacy', 'user', digest, 'thumbnail')).toBeNull()

    createSession({ id: 'animated', title: 'Animation', createdAt: 1, updatedAt: 1 })
    const pixels = Buffer.concat([Buffer.alloc(720 * 12 * 3, 255), Buffer.alloc(720 * 12 * 3, 0)])
    const gif = await encodeFixture({ pixels, raw: { width: 720, height: 24, channels: 3, pageHeight: 12 } }, { format: 'gif', delay: [80, 120] })
    expect((await fixtureMetadata(gif)).pages).toBe(2)
    appendLegacySessionHistoryForTest('animated', [{ sessionId: 'animated', id: 'image', role: 'user', timestamp: 1, isComplete: true, content: '',
      attachments: JSON.stringify([{ type: 'image', name: 'animated.gif', mimeType: 'image/gif', content: gif.toString('base64') }]) }])
    const gifDigest = createHash('sha256').update(gif).digest('hex')
    const thumbnail = await openSessionImage(getDb(), 'animated', 'image', gifDigest, 'thumbnail')
    expect(thumbnail?.type).toBe('image/gif')
    expect(Buffer.from(await thumbnail!.arrayBuffer())).toEqual(gif)
  })

  it('resolves persisted tool-row images by toolCallId before terminal assistant commit', async () => {
    const sessionId = 'live-tool-call-image'
    const bytes = await encodeFixture({ create: { width: 320, height: 180, channels: 3, background: 'green' } })
    const digest = createHash('sha256').update(bytes).digest('hex')
    const image = { type: 'image' as const, name: 'cal_feet_ruler.png', source: { type: 'base64' as const, mediaType: 'image/png', data: bytes.toString('base64') } }
    await seedProfiledCoreSession(sessionId, {
      createdAt: 1,
      updatedAt: 3,
      messages: [
        { id: 'u-1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'Check ruler' }] },
        { id: 'a-step', role: 'assistant', createdAt: 2, content: [], toolCalls: [{ id: 'call-ruler-1', name: 'view_image', arguments: {}, argumentsJson: '{}' }] },
        { id: 't-step', role: 'tool', createdAt: 3, toolResult: { callId: 'call-ruler-1', toolName: 'view_image', status: 'completed', isError: false }, content: [image] },
      ],
      turns: [{ id: 'turn-live', status: 'running', startedAt: 1, inputMessageId: 'u-1', outputMessageIds: ['a-step', 't-step'] }],
      contextCheckpoints: [],
    }, 'Live Tool Image')
    const db = getDb()
    const descriptors = await describeSessionImages(db, sessionId, 'provisional-live-id', 'call-ruler-1')
    expect(descriptors).toEqual([{ index: 0, name: 'cal_feet_ruler.png', digest, byteLength: bytes.length, mimeType: 'image/png', width: 320, height: 180 }])
    const opened = await openSessionImage(db, sessionId, 'provisional-live-id', digest, 'original', 'call-ruler-1')
    expect(Buffer.from(await opened!.arrayBuffer())).toEqual(bytes)
  })
})

describe('saved tool output readback and off-main reader', () => {
  it('tracks only the inherited entry, lineage edges, image owner and referenced blobs', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE messages(session_id TEXT,id TEXT,role TEXT,history_sequence INTEGER,metadata TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY,metadata TEXT,title TEXT);
        CREATE TABLE session_history_heads(session_id TEXT,current_rollout_id TEXT);
        CREATE TABLE session_history_rollouts(rollout_id TEXT,session_id TEXT,history_base_rollout_id TEXT,history_base_end_ordinal_exclusive INTEGER);
        CREATE TABLE session_history_entries(rollout_id TEXT,entry_ordinal INTEGER,payload_json TEXT);
        CREATE TABLE history_image_refs(owner TEXT,slot_key INTEGER,digest TEXT);
        CREATE TABLE session_image_blobs(digest TEXT PRIMARY KEY,bytes BLOB);
        INSERT INTO sessions VALUES('s',NULL,'title');
        INSERT INTO session_history_heads VALUES('s','child');
        INSERT INTO session_history_rollouts VALUES('child','s','parent',4),('parent','p',NULL,0),('else','other',NULL,0);
        INSERT INTO session_history_entries VALUES('parent',2,'saved'),('parent',3,'another');
        INSERT INTO history_image_refs VALUES('parent',2,'img-a'),('parent',3,'img-b');
        INSERT INTO session_image_blobs VALUES('img-a',x'01'),('img-b',x'02');
        INSERT INTO messages VALUES('s','m','assistant',3,'{"hbsInheritedPlainMessageV1":["parent",2,"digest","preview",2]}')`)
      const r = { sessionId: 's', messageId: 'm', historySequence: 3, toolCallId: 'call', resultVersion: 'test', offset: 0 }
      const open = () => db.transaction(() => captureToolResultWitness(db, 'view', r)).immediate()
      const check = () => currentToolResultWitness(db, 'view', r)
      db.exec('CREATE TEMP TABLE messages AS SELECT * FROM main.messages; UPDATE temp.messages SET metadata=NULL')
      const schema = db.pragma('main.schema_version', { simple: true })
      expect(db.transaction(check)()).toBeUndefined()
      expect(db.pragma('main.schema_version', { simple: true })).toBe(schema)
      const before = open()
      db.exec(`UPDATE sessions SET title='new'; UPDATE session_history_entries SET payload_json='x' WHERE entry_ordinal=3;
        UPDATE history_image_refs SET digest='img-c' WHERE slot_key=3;
        UPDATE session_image_blobs SET bytes=x'03' WHERE digest='img-b';
        UPDATE session_history_rollouts SET session_id='new' WHERE rollout_id='else'`)
      expect(check()).toBe(before)
      for (const sql of [
        "UPDATE session_history_rollouts SET history_base_end_ordinal_exclusive=3 WHERE rollout_id='child'",
        "UPDATE session_history_entries SET payload_json='changed' WHERE entry_ordinal=2",
        "UPDATE history_image_refs SET digest=digest WHERE slot_key=2",
        "UPDATE session_image_blobs SET bytes=x'04' WHERE digest='img-a'",
      ]) {
        const last = open()
        db.exec('BEGIN')
        db.exec(sql)
        expect(check()).toBeUndefined()
        db.exec('ROLLBACK')
        expect(check()).toBe(last)
        db.exec(sql)
        expect(check()).toBeUndefined()
      }
    } finally { db.close() }
  })

  it('ships a small display preview and reads the exact saved command and MCP text by visible call', () => {
    const database = new Database(':memory:')
    try {
      database.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT);
        CREATE TABLE messages (session_id TEXT, id TEXT, role TEXT, history_sequence INTEGER, tool_calls TEXT, metadata TEXT);`)
      const core = JSON.stringify({ [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' } })
      const addSession = database.prepare('INSERT INTO sessions VALUES (?, ?)')
      addSession.run('session', core)
      addSession.run('another-session', core)
      const output = `${'x'.repeat(32767)}😀${'中'.repeat(40000)}`
      const command = { id: 'cmd', name: 'exec_command', status: 'completed', arguments: { cmd: 'echo' },
        result: JSON.stringify({ data: { output, exit_code: 0, session_id: 21, next_offset: 17 }, ok: true }) }
      const mcp = { id: 'lookup', name: `mcp_${'a'.repeat(32)}`, status: 'completed', arguments: {},
        result: JSON.stringify({ content: [{ type: 'text', text: output }], ok: true }) }
      const rich = { ...mcp, id: 'rich', result: JSON.stringify({ content: [{ type: 'image', data: 'private-image' }], ok: true }) }
      const failed = { ...command, id: 'failed', status: 'failed' }
      const calls = [command, mcp, rich, failed]
      const transcript: HarnessMessage[] = [{
        id: 'message', role: 'assistant', content: [], createdAt: 1,
        toolCalls: calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args, argumentsJson: JSON.stringify(args) })),
      }, ...calls.map((call, index): HarnessMessage => ({
        id: `result-${index}`, role: 'tool', content: [{ type: 'text', text: call.result }], createdAt: index + 2,
        toolResult: { toolName: call.name, callId: call.id, status: call === failed ? 'failed' : 'completed', isError: call === failed },
        ...(call === mcp ? { metadata: { hbsMcpToolResultJson: 'private protocol envelope' } } : {}),
      }))]
      const stored = projectDecodedHarnessTranscriptToHbsDbMessages('session', transcript, 'durable')
      const toolCalls = stored[0]!.toolCalls!
      const addMessage = database.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL)')
      addMessage.run('session', 'message', 'assistant', 12, toolCalls)
      addMessage.run('session', 'private-tool-row', 'tool', 13, toolCalls)
      const source = (defer: boolean) => ({
        messages: projectDecodedCoreTranscriptForRenderer('session', transcript,
          stored.map((row, index) => ({ ...row, historySequence: index + 12 })), [], defer),
        historyRevision: 1, hasMore: false, firstHistorySequence: 12, lastHistorySequence: 12,
      })
      const inline = projectRendererMessagePage('session', source(false))
      const deferred = projectRendererMessagePage('session', source(true), true)
      expect(JSON.stringify(deferred).length).toBeLessThan(JSON.stringify(inline).length / 2)
      expect(JSON.stringify(deferred)).not.toContain('private protocol envelope')
      const [commandPreview, mcpPreview, richPreview, failedPreview] = deferred.messages[0]!.toolCalls!
      expect(JSON.parse(commandPreview!.result!).data).toMatchObject({ exit_code: 0, session_id: 21, next_offset: 17 })
      expect(richPreview?.resultReadback).toBeUndefined()
      expect(failedPreview?.resultReadback).toBeUndefined()
      for (const preview of [commandPreview!, mcpPreview!]) {
        const locator = preview.resultReadback!
        const pages = []
        let offset: number | null = 0
        while (offset !== null) {
          const page = readRendererToolResultTextInDatabase(database, { ...locator, offset })
          expect(page.offset).toBe(offset)
          pages.push(page.text)
          offset = page.nextOffset
        }
        expect(pages).toHaveLength(3)
        expect(pages[0]).toHaveLength(32767)
        expect(pages[1]?.startsWith('😀')).toBe(true)
        expect(pages.join('')).toBe(output)
        expect(() => readRendererToolResultTextInDatabase(database, { ...locator, offset: 0, sessionId: 'another-session' })).toThrow('unavailable')
        expect(() => readRendererToolResultTextInDatabase(database, { ...locator, offset: 0, historySequence: 11 })).toThrow('unavailable')
        expect(() => readRendererToolResultTextInDatabase(database, { ...locator, offset: 0, messageId: 'private-tool-row', historySequence: 13 })).toThrow('unavailable')
      }
      const locator = commandPreview!.resultReadback!
      expect(() => readRendererToolResultTextInDatabase(database, { ...locator, toolCallId: 'failed', offset: 0 })).toThrow('unavailable')
      expect(() => readRendererToolResultTextInDatabase(database, { ...locator, toolCallId: 'rich', offset: 0 })).toThrow('unavailable')
      const views = new OpenToolResultTexts()
      const leased = (offset: number) => database.transaction(() => {
        const request = { ...locator, offset }
        return views.read(database, request, 'view-1', captureToolResultWitness(database, 'view-1', request))
      })()
      expect(leased(0).text).toBe(output.slice(0, 32767))
      const trace = vi.spyOn(database, 'prepare')
      expect(leased(32767).text).toBe(output.slice(32767, 65535))
      expect(trace.mock.calls.some(([sql]) => sql.includes('json_each'))).toBe(false)
      trace.mockRestore()
      database.exec('BEGIN')
      database.prepare("UPDATE messages SET role='tool' WHERE id='message'").run()
      expect(() => leased(32767)).toThrow('unavailable')
      database.exec('ROLLBACK')
      expect(leased(32767).text).toBe(output.slice(32767, 65535))
      const modified = JSON.stringify([{ ...command, result: command.result.replace('x', 'y') }, mcp])
      database.prepare('UPDATE messages SET tool_calls = ? WHERE id = ?').run(modified, 'message')
      expect(() => readRendererToolResultTextInDatabase(database, { ...locator, offset: 32767 })).toThrow('unavailable')
      expect(() => leased(32767)).toThrow('unavailable')
    } finally { database.close() }
  })

  it('tracks text CAS ref and blob mutations in tool readback witnesses and defers expanded tool types', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT);
        CREATE TABLE messages (session_id TEXT, id TEXT, role TEXT, history_sequence INTEGER, tool_calls TEXT, metadata TEXT);
        CREATE TABLE message_text_refs (owner TEXT, slot_key TEXT, digest TEXT);
        CREATE TABLE session_text_blobs (digest TEXT PRIMARY KEY, encoding INTEGER, raw_byte_length INTEGER, bytes BLOB);`)
      const core = JSON.stringify({ [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' } })
      db.prepare('INSERT INTO sessions VALUES (?, ?)').run('s', core)
      db.prepare('INSERT INTO session_text_blobs VALUES (?, 0, 4, ?)').run('t-a', Buffer.from('body'))
      db.prepare('INSERT INTO session_text_blobs VALUES (?, 0, 5, ?)').run('t-b', Buffer.from('other'))
      db.prepare('INSERT INTO message_text_refs VALUES (?, ?, ?)').run('s', 'm', 't-a')
      db.prepare('INSERT INTO message_text_refs VALUES (?, ?, ?)').run('s', 'other-msg', 't-b')
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL)').run('s', 'm', 'assistant', 2, '[]')
      const req = { sessionId: 's', messageId: 'm', historySequence: 2, toolCallId: 'c1', resultVersion: 'v1', offset: 0 }
      const open = () => db.transaction(() => captureToolResultWitness(db, 'text-view', req)).immediate()
      const check = () => currentToolResultWitness(db, 'text-view', req)
      const first = open()
      db.exec("UPDATE session_text_blobs SET bytes=X'6f74686572' WHERE digest='t-b'")
      expect(check()).toBe(first)
      db.exec('BEGIN')
      db.exec("UPDATE session_text_blobs SET bytes=X'626f647a' WHERE digest='t-a'")
      expect(check()).toBeUndefined()
      db.exec('ROLLBACK')
      expect(check()).toBe(first)
      db.exec("DELETE FROM message_text_refs WHERE owner='s' AND slot_key='m'")
      expect(check()).toBeUndefined()

      const bigFile = 'export const line = 12345;\n'.repeat(500)
      const bigWeb = 'Fetched article body paragraph text. '.repeat(300)
      const bigGeneric = 'Generic structured tool payload line. '.repeat(300)
      const expandedCalls: Array<{ id: string; name: string; status: string; arguments: Record<string, string>; result: string }> = [
        { id: 'c-read', name: 'read', status: 'completed', arguments: { path: 'a.ts' }, result: JSON.stringify({ ok: true, data: { path: 'a.ts', startLine: 1, endLine: 500, content: bigFile } }) },
        { id: 'c-web', name: 'web_fetch', status: 'completed', arguments: { url: 'https://example.com' }, result: JSON.stringify({ ok: true, data: { url: 'https://example.com', excerpt: bigWeb } }) },
        { id: 'c-gen', name: 'custom_analyzer', status: 'completed', arguments: {}, result: JSON.stringify({ ok: true, data: { text: bigGeneric } }) },
        { id: 'c-edit', name: 'file_edit', status: 'completed', arguments: {}, result: JSON.stringify({ ok: true, data: { content: bigFile } }) },
        { id: 'c-structured', name: 'manage_plugins', status: 'completed', arguments: {}, result: JSON.stringify({ ok: true, data: { installation: { description: bigGeneric, apps: [{ id: 'main' }] } } }) },
      ]
      const transcript: HarnessMessage[] = [
        { id: 'a-exp', role: 'assistant', content: [], createdAt: 1, toolCalls: expandedCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments, argumentsJson: JSON.stringify(c.arguments) })) },
        ...expandedCalls.map((c, idx): HarnessMessage => ({
          id: `t-exp-${idx}`, role: 'tool', content: [{ type: 'text', text: c.result }], createdAt: idx + 2,
          toolResult: { toolName: c.name, callId: c.id, status: 'completed', isError: false },
        })),
      ]
      const stored = projectDecodedHarnessTranscriptToHbsDbMessages('s', transcript, 'durable')
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL)').run('s', 'a-exp', 'assistant', 10, stored[0]!.toolCalls!)
      const page = projectRendererMessagePage('s', {
        messages: projectDecodedCoreTranscriptForRenderer('s', transcript, stored.map((r, i) => ({ ...r, historySequence: 10 + i })), [], true),
        historyRevision: 1, hasMore: false, firstHistorySequence: 10, lastHistorySequence: 10,
      }, true)
      const [readCall, webCall, genCall, editCall, structuredCall] = page.messages[0]!.toolCalls!
      expect(readCall?.resultReadback).toBeDefined()
      expect(webCall?.resultReadback).toBeDefined()
      expect(genCall?.resultReadback).toBeDefined()
      expect(editCall?.resultReadback).toBeUndefined()
      expect(structuredCall?.resultReadback).toBeUndefined()
      expect(structuredCall?.result).toContain(bigGeneric)
      expect(readRendererToolResultTextInDatabase(db, { ...readCall!.resultReadback!, offset: 0 }).text).toBe(bigFile)
      expect(readRendererToolResultTextInDatabase(db, { ...webCall!.resultReadback!, offset: 0 }).text).toBe(bigWeb)
      expect(readRendererToolResultTextInDatabase(db, { ...genCall!.resultReadback!, offset: 0 }).text).toBe(bigGeneric)
    } finally { db.close() }
  })

  it('reads private memory results on owner connection and serves live file readbacks off Main', async () => {
    const mem = new Database(':memory:')
    try {
      mem.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,metadata TEXT);
        CREATE TABLE messages(session_id TEXT,id TEXT,role TEXT,history_sequence INTEGER,tool_calls TEXT,metadata TEXT,PRIMARY KEY(session_id,id));`)
      mem.prepare("INSERT INTO sessions VALUES('s',?)").run(JSON.stringify({ harnessSessionTranscriptOwnerV1: { schemaVersion: 1, owner: 'core_v1' } }))
      const memOutput = 'x'.repeat(32767) + '\ud800!'
      const name = 'exec_command', memResult = JSON.stringify({ output: memOutput })
      mem.prepare("INSERT INTO messages VALUES('s','m','assistant',1,?,NULL)").run(JSON.stringify([{ id: 'c', name, status: 'completed', result: memResult }]))
      const memReq = { sessionId: 's', messageId: 'm', historySequence: 1, toolCallId: 'c', resultVersion: hashRendererToolResult(name, memResult), offset: 0 }
      expect(await readOpenToolResult(mem, memReq, 'view')).toEqual({ offset: 0, text: memOutput.slice(0, 32768), nextOffset: 32768 })
      const memPending = readOpenToolResult(mem, memReq, 'view')
      releaseOpenToolResult(mem, 'view')
      await expect(memPending).rejects.toThrow('unavailable')
      expect((await readOpenToolResult(mem, { ...memReq, offset: 32768 }, 'view')).text).toBe('!')
      mem.exec("UPDATE messages SET tool_calls = '[]'")
      await expect(readOpenToolResult(mem, memReq, 'view')).rejects.toThrow('unavailable')
    } finally { await closeToolResultReader(mem); mem.close() }

    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const dir = await mkdtemp(path.join(parent, 'tool-result-reader-'))
    const db = new Database(path.join(dir, 'chat.db'))
    let readers: typeof Reader | undefined, external: Database.Database | undefined
    try {
      await build({ entryPoints: ['renderer-tool-result-reader', 'renderer-tool-result-worker'].map(file => path.resolve('electron/services/persistence', file + '.ts')),
        outdir: dir, bundle: true, packages: 'external', platform: 'node', format: 'cjs' })
      readers = createRequire(import.meta.url)(path.join(dir, 'renderer-tool-result-reader.js')) as typeof Reader
      db.pragma('journal_mode=WAL')
      db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,metadata TEXT);
        CREATE TABLE messages(session_id TEXT,id TEXT,role TEXT,history_sequence INTEGER,tool_calls TEXT,metadata TEXT,PRIMARY KEY(session_id,id));`)
      db.prepare("INSERT INTO sessions VALUES ('s',?)").run(JSON.stringify({ harnessSessionTranscriptOwnerV1: { schemaVersion: 1, owner: 'core_v1' } }))
      const output = 'a'.repeat(32767) + '😀' + 'b'.repeat(8 * 1024 * 1024)
      const result = JSON.stringify({ output }), name = 'exec_command'
      const calls = JSON.stringify([{ id: 'c', name, status: 'completed', result }])
      db.prepare("INSERT INTO messages VALUES ('s','m','assistant',1,?,NULL)").run(calls)
      const request = { sessionId: 's', messageId: 'm', historySequence: 1, toolCallId: 'c', resultVersion: hashRendererToolResult(name, result), offset: 0 }
      let beats = 0
      const timer = setInterval(() => beats++, 1)
      try {
        const first = await readers.readOpenToolResult(db, request, 'first-view')
        expect(first.nextOffset).toBe(32767)
        expect(beats).toBeGreaterThan(0)
        const second = { ...request, offset: first.nextOffset! }
        const version = () => db.prepare('SELECT token FROM temp.hbs_open_tool_results WHERE reader=?').pluck().get('first-view')
        const firstVersion = version()
        external = new Database(db.name)
        external.prepare("INSERT INTO sessions VALUES('other',NULL)").run()
        external.prepare("INSERT INTO messages VALUES('other','m','assistant',1,'[]',NULL)").run()
        external.prepare("UPDATE sessions SET metadata=json_set(metadata,'$.label','new') WHERE id='s'").run()
        expect((await readers.readOpenToolResult(db, second, 'first-view')).text).toBe(output.slice(32767, 65535))
        expect(version()).toEqual(firstVersion)
        const isolated = new OpenToolResultTexts()
        const checked = () => db.transaction(() => isolated.read(db, second, 'isolated', 'unchanged-dispatch-token'))()
        expect(checked().text).toBe(output.slice(32767, 65535))
        external.prepare("UPDATE messages SET tool_calls='[]' WHERE id='m'").run()
        expect(checked).toThrow('unavailable')
        await expect(readers.readOpenToolResult(db, second, 'first-view')).rejects.toThrow('unavailable')
        external.prepare("UPDATE messages SET tool_calls=? WHERE id='m'").run(calls)
        const pending = readers.readOpenToolResult(db, request, 'first-view')
        readers.releaseOpenToolResult(db, 'first-view')
        const reopened = readers.readOpenToolResult(db, request, 'first-view')
        await expect(pending).rejects.toThrow(/unavailable|closed/)
        expect((await reopened).text).toBe(first.text)
        let replies = 0
        const post = Worker.prototype.postMessage
        const busy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message, ...rest) {
          if (message.request) this.prependOnceListener('message', () => {
            external!.prepare("UPDATE messages SET metadata=CASE WHEN metadata='a' THEN 'b' ELSE 'a' END WHERE session_id='other'").run()
          })
          return post.call(this, message, ...rest)
        })
        try {
          expect((await readers.readOpenToolResult(db, second, 'first-view')).text).toBe(output.slice(32767, 65535))
          expect(busy).toHaveBeenCalledTimes(2)
        } finally { busy.mockRestore() }
        const intercept = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message, ...rest) {
          if (message.request) this.prependOnceListener('message', () => {
            replies++
            if (replies === 1) external!.prepare("UPDATE messages SET tool_calls=tool_calls WHERE session_id='s'").run()
            if (replies === 2) external!.prepare("UPDATE messages SET tool_calls='[]' WHERE session_id='s'").run()
          })
          return post.call(this, message, ...rest)
        })
        try {
          await expect(readers.readOpenToolResult(db, second, 'first-view')).rejects.toThrow('unavailable')
          expect(replies).toBeGreaterThanOrEqual(2)
        } finally { intercept.mockRestore() }
      } finally { clearInterval(timer) }
    } finally {
      await readers?.closeToolResultReader(db)
      external?.close()
      db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 10 })
    }
  }, 15000)
})

describe('session navigation outline and cache usage read models', () => {
  const baseUsage: ProviderUsageMetadata = {
    scope: 'request',
    source: 'api',
    provider: 'openai',
    rawInputTokenSemantics: 'includes_cache_read_and_creation',
    rawOutputTokenSemantics: 'includes_reasoning',
    totalTokenSemantics: 'input_plus_output',
  }

  const textMsg = (id: string, role: HarnessMessage['role'], text: string, createdAt: number): HarnessMessage => ({
    id, role, content: [{ type: 'text', text }], createdAt,
  })

  const userMsg = (id: string, text: string, createdAt: number, requestId: string): HarnessMessage => ({
    id, role: 'user', content: [{ type: 'text', text }], createdAt,
    metadata: createHbsHarnessCoreUserMetadata({ displayContent: text, requestId, userMessageId: id }),
  })

  const assistantMsg = (
    id: string,
    text: string,
    createdAt: number,
    options: { requestId: string; userMessageId: string; providerUsage?: ProviderUsageMetadata; extraMetadata?: JsonObject; modelVisibility?: 'history_only' },
  ): HarnessMessage => {
    const baseMeta = createHbsHarnessCoreAssistantMetadata({
      requestId: options.requestId, userMessageId: options.userMessageId, backendType: 'native_agent', modelId: 'model-a',
      ...(options.providerUsage ? { providerMessageMetadata: { providerUsage: options.providerUsage } } : {}),
    })
    return {
      id, role: 'assistant', content: [{ type: 'text', text }], createdAt,
      ...(options.modelVisibility ? { modelVisibility: options.modelVisibility } : {}),
      metadata: options.extraMetadata ? { ...baseMeta, ...options.extraMetadata } : baseMeta,
    }
  }

  beforeEach(() => setupArtifactStorageRoot('session-outline-cache-'))
  afterEach(() => teardownArtifactStorageRoot())

  it('keeps inherited prompt, reply, and attachment-only outline excerpts across lightweight branches', async () => {
    await seedProfiledCoreSession('outline-source', {
      modelId: 'model', createdAt: 1, updatedAt: 2,
      messages: [textMsg('prompt', 'user', `说明数据库索引${'📖'.repeat(500)}`, 1), textMsg('reply', 'assistant', `核对了索引和页游标${'🔍'.repeat(500)}`, 2)],
      turns: [{ id: 'turn', status: 'completed', inputMessageId: 'prompt', assistantMessageId: 'reply', outputMessageIds: ['reply'], startedAt: 1, completedAt: 2 }],
      contextCheckpoints: [],
    })
    const sourceOutline = getDb().transaction(() => readSessionNavigationOutlineInDatabase(getDb(), 'outline-source'))()
    createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: 'outline-source', throughMessageId: 'reply', timestamp: 3,
      targetSession: { id: 'outline-branch', title: 'Outline branch', createdAt: 3, updatedAt: 3 },
    })
    await closeDatabase()
    const rows = getDb().prepare('SELECT content, metadata FROM messages WHERE session_id = ? ORDER BY history_sequence').all('outline-branch') as { content: string; metadata: string }[]
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.content === '' && Object.hasOwn(JSON.parse(row.metadata), INHERITED_PLAIN_MESSAGE_METADATA_KEY))).toBe(true)
    expect(getDb().transaction(() => readSessionNavigationOutlineInDatabase(getDb(), 'outline-branch'))().turns).toEqual(sourceOutline.turns)

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    await seedProfiledCoreSession('outline-att', {
      modelId: 'model', createdAt: 1, updatedAt: 2,
      messages: [
        { id: 'prompt-image', role: 'user', createdAt: 1, content: [{ type: 'image', name: 'diagram.png', source: { type: 'base64', mediaType: 'image/png', data: png } }] },
        textMsg('reply-image', 'assistant', '已解析附图。', 2),
      ],
      turns: [{ id: 'turn-img', status: 'completed', inputMessageId: 'prompt-image', assistantMessageId: 'reply-image', outputMessageIds: ['reply-image'], startedAt: 1, completedAt: 2 }],
      contextCheckpoints: [],
    })
    const attSource = getDb().transaction(() => readSessionNavigationOutlineInDatabase(getDb(), 'outline-att'))()
    expect(attSource.turns[0]?.promptExcerpt).toBe('附件与引用')
    createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: 'outline-att', throughMessageId: 'reply-image', timestamp: 3,
      targetSession: { id: 'outline-att-branch', title: 'Att branch', createdAt: 3, updatedAt: 3 },
    })
    expect(getDb().transaction(() => readSessionNavigationOutlineInDatabase(getDb(), 'outline-att-branch'))().turns).toEqual(attSource.turns)
  })

  it('builds a full-session turn outline skipping hidden tool rows and capturing compaction headlines', async () => {
    const t0 = Date.UTC(2026, 10, 17, 12, 5, 0)
    await seedProfiledCoreSession('outline-core-session', {
      modelId: 'model-1', createdAt: t0, updatedAt: t0 + 65_000,
      messages: [
        textMsg('u-1', 'user', '第一轮：梳理数据库索引', t0),
        { ...textMsg('a-1-tool', 'assistant', '', t0 + 1_000), toolCalls: [{ id: 'call-1', name: 'read_file', arguments: {}, argumentsJson: '{}' }], assistantParts: [{ type: 'tool_call', callId: 'call-1' }] },
        { ...textMsg('nested-child', 'assistant', '', t0 + 1_500), toolCalls: [{ id: 'child-1', name: 'read', arguments: {}, argumentsJson: '{}' }], modelVisibility: 'history_only', metadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'call-1', modelTurn: 1 } } },
        { ...textMsg('nested-child-res', 'tool', 'nested result', t0 + 1_800), toolResult: { callId: 'child-1', toolName: 'read', status: 'completed', isError: false }, modelVisibility: 'history_only', metadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'call-1', modelTurn: 1 } } },
        { ...textMsg('tool-res-1', 'tool', 'internal tool output', t0 + 2_000), toolResult: { callId: 'call-1', toolName: 'read_file', status: 'completed', isError: false } },
        textMsg('a-1-final', 'assistant', '# 索引检查结果\n已确认 `idx_messages_visible_history` 可直接复用。', t0 + 3_000),
        textMsg('u-2', 'user', '第二轮：继续设计胶囊浮层', t0 + 60_000),
        textMsg('a-2-final', 'assistant', '胶囊浮层支持按时间查看并一键跳转。', t0 + 65_000),
      ],
      turns: [
        { id: 'turn-1', inputMessageId: 'u-1', assistantMessageId: 'a-1-final', status: 'completed', startedAt: t0, completedAt: t0 + 3_000, outputMessageIds: ['a-1-tool', 'nested-child', 'nested-child-res', 'tool-res-1', 'a-1-final'] },
        { id: 'turn-2', inputMessageId: 'u-2', assistantMessageId: 'a-2-final', status: 'completed', startedAt: t0 + 60_000, completedAt: t0 + 65_000, outputMessageIds: ['a-2-final'] },
      ],
      contextCheckpoints: [{
        id: 'cp-1', createdAt: t0 + 4_000, sourceMessageCount: 6,
        sourceMessageIds: ['u-1', 'a-1-tool', 'nested-child', 'nested-child-res', 'tool-res-1', 'a-1-final'],
        summary: [{ type: 'text', text: '[HongBaoShu Context Compaction Summary]\n## 摘要\n完成数据库索引核查与首轮方案' }],
        estimatedTokensBefore: 1200, estimatedTokensAfter: 300, metadata: { contextCompactionMode: 'manual' },
      }],
    })
    const outline = getDb().transaction(() => readSessionNavigationOutlineInDatabase(getDb(), 'outline-core-session'))()
    expect(outline.turns).toHaveLength(2)
    expect(outline.turns[0]).toMatchObject({
      id: 'u-1', replyMessageId: 'a-1-final', promptExcerpt: '第一轮：梳理数据库索引',
      replyExcerpt: '索引检查结果 已确认 `idx_messages_visible_history` 可直接复用。',
      compactionBoundaryAfter: true, compactionHeadline: '完成数据库索引核查与首轮方案',
    })
    expect(outline.turns[1]).toMatchObject({ id: 'u-2', replyMessageId: 'a-2-final', promptExcerpt: '第二轮：继续设计胶囊浮层' })
  })

  it('aggregates core_v1 cache usage, excludes nested-tool rows, hydrates branches, and splits boundaries without double counting', async () => {
    await seedProfiledCoreSession('cache-core', {
      modelId: 'model-a', createdAt: 1, updatedAt: 6,
      messages: [
        userMsg('u1', 'First turn', 1, 'req-1'),
        { ...assistantMsg('a1-step1', 'Checking...', 2, { requestId: 'req-1', userMessageId: 'u1', providerUsage: { ...baseUsage, requestSequence: 1, providerRequestId: 'pr-1', inputTokens: 100_000, cacheReadInputTokens: 0 } }),
          toolCalls: [{ id: 'call-1', name: 'read_file', arguments: {}, argumentsJson: '{}' }], assistantParts: [{ type: 'text', text: 'Checking...' }, { type: 'tool_call', callId: 'call-1' }] },
        { ...assistantMsg('a1-nested', 'Subagent hidden', 3, { requestId: 'req-nested', userMessageId: 'u1', modelVisibility: 'history_only',
          providerUsage: { ...baseUsage, requestSequence: 1, providerRequestId: 'pr-nested', inputTokens: 500_000, cacheReadInputTokens: 500_000 },
          extraMetadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'call-1', modelTurn: 1 } } }),
          toolCalls: [{ id: 'child-1', name: 'read', arguments: {}, argumentsJson: '{}' }] },
        { id: 'nested-res', role: 'tool', content: [{ type: 'text', text: 'nested' }], createdAt: 3, toolResult: { callId: 'child-1', toolName: 'read', status: 'completed', isError: false }, modelVisibility: 'history_only', metadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'call-1', modelTurn: 1 } } },
        { id: 'tool-res-1', role: 'tool', content: [{ type: 'text', text: 'result' }], createdAt: 3, toolResult: { callId: 'call-1', toolName: 'read_file', status: 'completed', isError: false } },
        assistantMsg('a1-terminal', 'Done 1', 4, { requestId: 'req-1', userMessageId: 'u1', providerUsage: { ...baseUsage, scope: 'turn', requestSequence: 2, requests: [
          { requestSequence: 1, providerRequestId: 'pr-1', inputTokens: 100_000, cacheReadInputTokens: 0 },
          { requestSequence: 2, providerRequestId: 'pr-2', inputTokens: 20_000, cacheReadInputTokens: 18_480 },
        ] } }),
        userMsg('u2', 'Second turn', 5, 'req-2'),
        assistantMsg('a2-terminal', 'Done 2', 6, { requestId: 'req-2', userMessageId: 'u2', providerUsage: { ...baseUsage, scope: 'turn', requestSequence: 1, requests: [
          { requestSequence: 1, providerRequestId: 'pr-3', inputTokens: 30_000, cacheReadInputTokens: 27_000 },
        ] } }),
      ],
      turns: [
        { id: 'turn-1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a1-terminal', outputMessageIds: ['a1-step1', 'a1-nested', 'nested-res', 'tool-res-1', 'a1-terminal'], startedAt: 1, completedAt: 4 },
        { id: 'turn-2', status: 'completed', inputMessageId: 'u2', assistantMessageId: 'a2-terminal', outputMessageIds: ['a2-terminal'], startedAt: 5, completedAt: 6 },
      ],
      contextCheckpoints: [],
    })
    const summary = getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: 'cache-core' }))()
    expect(summary).toMatchObject({
      sessionId: 'cache-core', cachedInputTokens: 45_480, cacheMeasuredInputTokens: 150_000,
      hasAssistantMessage: true, latest: { inputTokens: 30_000, cacheReadInputTokens: 27_000 },
    })
    expect(summary.historyRevision).toBeGreaterThan(0)

    createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: 'cache-core', throughMessageId: 'a2-terminal', timestamp: 7,
      targetSession: { id: 'cache-branch', title: 'Branch', createdAt: 7, updatedAt: 7 },
    })
    await closeDatabase()
    expect(getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: 'cache-branch' }))()).toMatchObject({
      sessionId: 'cache-branch', cachedInputTokens: summary.cachedInputTokens,
      cacheMeasuredInputTokens: summary.cacheMeasuredInputTokens, latest: summary.latest,
    })

    const turn2TerminalUsage: ProviderUsageMetadata = {
      ...baseUsage, scope: 'turn', requestSequence: 2, requests: [
        { requestSequence: 1, providerRequestId: 'pr-t2-1', inputTokens: 20_000, cacheReadInputTokens: 15_000 },
        { requestSequence: 2, providerRequestId: 'pr-t2-2', inputTokens: 25_000, cacheReadInputTokens: 22_000 },
      ],
    }
    await seedProfiledCoreSession('cache-split', {
      modelId: 'model-a', createdAt: 1, updatedAt: 6,
      messages: [
        userMsg('u1', 'T1', 1, 'req-1'),
        assistantMsg('a1', 'R1', 2, { requestId: 'req-1', userMessageId: 'u1', providerUsage: { ...baseUsage, scope: 'turn', requestSequence: 1, requests: [{ requestSequence: 1, providerRequestId: 'pr-t1', inputTokens: 10_000, cacheReadInputTokens: 4_000 }] } }),
        userMsg('u2', 'T2', 3, 'req-2'),
        assistantMsg('a2-step1', 'S1', 4, { requestId: 'req-2', userMessageId: 'u2', providerUsage: { ...baseUsage, requestSequence: 1, providerRequestId: 'pr-t2-1', inputTokens: 20_000, cacheReadInputTokens: 15_000 } }),
        assistantMsg('a2-terminal', 'F', 5, { requestId: 'req-2', userMessageId: 'u2', providerUsage: turn2TerminalUsage }),
      ],
      turns: [
        { id: 't1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'], startedAt: 1, completedAt: 2 },
        { id: 't2', status: 'completed', inputMessageId: 'u2', assistantMessageId: 'a2-terminal', outputMessageIds: ['a2-step1', 'a2-terminal'], startedAt: 3, completedAt: 5 },
      ],
      contextCheckpoints: [],
    })
    const full = getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: 'cache-split' }))()
    const prefix = getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: 'cache-split', beforeMessageId: 'a2-terminal' }))()
    expect(prefix).toMatchObject({ cachedInputTokens: 4_000, cacheMeasuredInputTokens: 10_000, hasAssistantMessage: true })
    const merged = mergeSessionCacheUsageSummaries(prefix, summarizeSessionCacheUsage([
      { id: 'a2-terminal', role: 'assistant', meta: { requestId: 'req-2', userMessageId: 'u2', providerUsage: turn2TerminalUsage } },
    ]))
    expect(merged).toEqual({
      cachedInputTokens: full.cachedInputTokens, cacheMeasuredInputTokens: full.cacheMeasuredInputTokens,
      hasAssistantMessage: full.hasAssistantMessage, latest: full.latest,
    })

    createSession({ id: 'cache-empty', title: 'Empty', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    expect(getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: 'cache-empty' }))()).toEqual({
      sessionId: 'cache-empty', historyRevision: 0, cachedInputTokens: null, cacheMeasuredInputTokens: null, hasAssistantMessage: false,
    })
    expect(getDb().transaction(() => readSessionCacheUsageInDatabase(getDb(), { sessionId: '  ' }))()).toEqual({
      sessionId: '', historyRevision: 0, cachedInputTokens: null, cacheMeasuredInputTokens: null, hasAssistantMessage: false,
    })
  })
})

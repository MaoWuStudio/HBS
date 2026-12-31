// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  createHarnessCore,
  decodeHarnessDeferredSessionSnapshot,
  DEFAULT_HARNESS_CONFIG,
  HARNESS_NESTED_TOOL_METADATA_KEY,
  HARNESS_TOOL_SIZED_IMAGE_INDICES,
  projectCompactionSourceMessages,
  projectModelMessages,
  readToolSizedImageHint,
  type HarnessMessage,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'

import {
  getMainSessionRuntimeAuthorityGeneration,
  revokeMainSessionRuntimeAuthority,
} from '../session-runtime-authority-lifecycle'
import {
  closeDatabase,
  getDb,
  getMessages,
  restoreSessionFromTrash,
  trashSession,
} from './app-database'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'
import { readHbsHarnessCoreSamplingRetry } from './hbs-harness-core-session-history-read'
import { projectHarnessTranscriptToHbsDbMessages } from './hbs-harness-message-codec'
import {
  createHbsHarnessStorage,
  readPriorCoreHydrationTexts,
  readRetainedCoreAssistantMetadataInDatabase,
  readVerifiedCoreDispatchBoundaryInDatabase,
} from './hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE } from './hbs-harness-storage-schema'
import * as plainTranscript from './plain-transcript-read'
import * as sessionHistoryLineage from './session-history-lineage'
import { serializeSessionHistoryMessageSnapshot } from './session-history-lineage-codec'
import { inspectMessageImageContentSlots, unpackMessageRow } from './session-message-reader'
import {
  createOwnedSession,
  createStorage,
  runningTurn,
  seedToolImageHistory,
  setupHarnessStorageTestLifecycle,
  snapshot,
  textMessage,
} from './test-support/harness-storage-harness'

describe('HbsHarnessStorage images, branching, and lineage integrity', () => {
  setupHarnessStorageTestLifecycle(storageRoot)

  describe('stored image BLOBs, lazy hydration, and branching', () => {
    it.each([true, false])('keeps historical images packed when a tool initializes its tables mid-turn (sealed=%s)', async sealed => {
      const { seed, content } = seedToolImageHistory('image-save-schema-change')
      await createStorage().save(sealed ? seed : { ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      const storage = createStorage()
      const session = (await storage.loadForTurn(seed.id))!
      const next = decodeHarnessDeferredSessionSnapshot({ ...session, revision: 1, updatedAt: 31 }, session)
      const db = getDb()
      db.exec('CREATE TABLE tool_journal (id TEXT PRIMARY KEY)')
      const materialize = vi.spyOn(sessionHistoryLineage, 'materializeSessionHistoryRollout')
      try {
        await storage.save(next, 0)
        expect(materialize).toHaveBeenCalledTimes(1)
        expect(materialize.mock.calls[0]?.[1].imageVerification).toBeDefined()
      } finally {
        materialize.mockRestore()
      }
      await closeDatabase()
      const saved = await createStorage().loadForTurn(seed.id)
      expect(saved?.revision).toBe(1)
      expect(saved?.messages.find(message => message.id === 'r-0')?.content).toEqual(content(0))
    })

    it('rechecks verified history images after another SQLite connection replaces their bytes', async () => {
      const id = 'image-proof-external-commit'
      const { seed } = seedToolImageHistory(id)
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      await createStorage().loadForTurn(id)
      const other = new Database(getDb().name)
      try {
        other.prepare('UPDATE session_image_blobs SET bytes=zeroblob(length(bytes)) WHERE digest=(SELECT min(digest) FROM session_image_blobs)').run()
      } finally {
        other.close()
      }
      await expect(createStorage().loadForTurn(id)).rejects.toThrow()
    })

    it('resolves a forked user image text from its sealed entry and isolates a broken inheritance binding', async () => {
      const id = 'user-image-lineage'
      createOwnedSession(id)
      const messages = [
        textMessage('u1', 'user', 'old', 10),
        textMessage('a1', 'assistant', 'ok', 11),
        textMessage('u2', 'user', '', 12, {
          content: [{ type: 'text', text: 'retained text' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
        }),
        textMessage('a2', 'assistant', 'done', 13),
      ]
      const seed = snapshot({
        sessionId: id,
        revision: 0,
        updatedAt: 13,
        messages,
        turns: [0, 1].map(i => ({
          id: `t${i}`,
          status: 'completed',
          inputMessageId: messages[i * 2]!.id,
          assistantMessageId: messages[i * 2 + 1]!.id,
          outputMessageIds: [messages[i * 2 + 1]!.id],
          startedAt: 10 + i * 2,
          completedAt: 11 + i * 2,
        })),
        checkpoints: [{
          id: 'cp',
          createdAt: 11,
          sourceMessageCount: 2,
          sourceMessageIds: ['u1', 'a1'],
          summary: [{ type: 'text', text: 'old' }],
          estimatedTokensBefore: 2,
          estimatedTokensAfter: 1,
        }],
      })
      const storage = createStorage()
      await storage.save({ ...seed, contextCheckpoints: [] }, null)
      const initialReads = vi.spyOn(getDb(), 'prepare')
      try {
        expect(readPriorCoreHydrationTexts(getDb(), id)).toEqual(['old', 'retained text'])
        expect(initialReads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toEqual([])
      } finally {
        initialReads.mockRestore()
      }
      await storage.save({ ...seed, revision: 1 }, 0)
      await closeDatabase()
      const beforeFork = await storage.loadForTurn(id)
      expect(Object.getOwnPropertyDescriptor(beforeFork!.messages[2], 'content')?.get).toBeTypeOf('function')
      const forkReads = vi.spyOn(getDb(), 'prepare')
      let parent = id
      for (let i = 0; i < 24; i++) {
        parent = createHbsHarnessCoreSessionBranchThrough({
          sourceSessionId: parent,
          targetSession: { id: `image-child-${i}`, title: 'Branch', createdAt: 20 + i, updatedAt: 20 + i },
        }).sessionId
        if (i === 0) expect((await storage.loadForTurn(id)) === beforeFork).toBe(false)
      }
      expect(forkReads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toHaveLength(0)
      forkReads.mockRestore()
      const db = getDb()
      const marker = db.prepare("SELECT metadata FROM messages WHERE session_id=? AND id='u2'").pluck().get(parent) as string
      expect(JSON.parse(marker)).toHaveProperty('hbsInheritedPlainMessageV1')
      const row = db.prepare(`SELECT session_id AS sessionId, id, role, content, metadata, history_sequence AS historySequence,
        attachments, tool_calls AS toolCalls FROM messages WHERE session_id=? AND id='u2'`).get(parent) as {
        sessionId: string
        id: string
        role: string
        content: string
        metadata: string
        historySequence: number
      }
      let read: (() => Buffer | undefined) | undefined
      unpackMessageRow(db, row, { imageRead: 'references', captureImage: (_, source) => { read = source.read } })
      expect(read?.()?.toString()).toBe('hello')
      expect(inspectMessageImageContentSlots(db, row).slots).toMatchObject([{ byteLength: 5 }])
      expect(unpackMessageRow(db, row, { imageRead: 'text' }).metadata).not.toContain('aGVsbG8=')
      expect(unpackMessageRow(db, row, { imageRead: 'user_only' }).metadata).toContain('aGVsbG8=')
      const reads = vi.spyOn(db, 'prepare')
      try {
        expect(readPriorCoreHydrationTexts(db, parent)).toEqual(['retained text'])
        db.prepare("UPDATE messages SET metadata = ? WHERE session_id=? AND id='u2'").run(marker.replace(/[a-f0-9]{64}/u, '0'.repeat(64)), parent)
        expect(readPriorCoreHydrationTexts(db, parent)).toBeUndefined()
        expect(reads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toEqual([])
        expect(readPriorCoreHydrationTexts(db, id)).toEqual(['retained text'])
      } finally {
        reads.mockRestore()
      }
    })

    it('reads retry metadata and inherited input text without reading image bytes in an uncompressed fork', async () => {
      const id = 'retry-images'
      createOwnedSession(id)
      const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: 'aGVsbG8=' } }
      const messages = [
        textMessage('u', 'user', '', 10, { content: [{ type: 'text', text: 'question' }, image] }),
        textMessage('a', 'assistant', '', 11, { content: [image], metadata: { note: 'retained' } }),
      ]
      const turn = {
        id: 't',
        inputMessageId: 'u',
        assistantMessageId: 'a',
        outputMessageIds: ['a'],
        status: 'completed' as const,
        startedAt: 10,
        completedAt: 11,
        samplingCheckpoint: { requestId: 'retry', messageIds: ['u'], contextCheckpointIds: [], modelTurn: 1, attempt: 1 },
        outcome: { status: 'incomplete' as const, reason: 'incomplete', retryable: true },
      }
      await createStorage().save(snapshot({ sessionId: id, revision: 0, messages, turn }), null)
      const retryBoundary = () => getDb().transaction(() => readVerifiedCoreDispatchBoundaryInDatabase(
        getDb(),
        id,
        { requestId: 'retry', assistantMessageId: 'a', userMessageId: 'u' },
      ))()
      expect(retryBoundary()).toBe(0)
      getDb().prepare('UPDATE sessions SET updated_at = updated_at + 1 WHERE id = ?').run(id)
      expect(retryBoundary()).toBe(0)
      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: id,
        targetSession: { id: 'retry-fork', title: 'Fork', createdAt: 12, updatedAt: 12 },
      }).sessionId
      const db = getDb()
      expect(retryBoundary()).toBeUndefined()
      expect(db.prepare("SELECT metadata FROM messages WHERE session_id=? AND id='u'").pluck().get(child)).toContain('hbsInheritedPlainMessageV1')
      const reads = vi.spyOn(db, 'prepare')
      try {
        expect(db.transaction(() => readRetainedCoreAssistantMetadataInDatabase(db, id, turn))()).toEqual({ note: 'retained' })
        expect(db.transaction(() => readRetainedCoreAssistantMetadataInDatabase(db, child, turn))()).toEqual({ note: 'retained' })
        expect(readHbsHarnessCoreSamplingRetry(child, 'a')).toEqual({ userMessageId: 'u', requestId: 'retry', content: 'question' })
        expect(reads.mock.calls.filter(([query]) => query.includes('SELECT b.bytes'))).toEqual([])
      } finally {
        reads.mockRestore()
      }
      const expanded = getMessages(id).find(message => message.id === 'a')!
      db.prepare("UPDATE messages SET metadata=?, attachments=? WHERE session_id=? AND id='a'")
        .run(expanded.metadata, expanded.attachments, id)
      expect(db.transaction(() => readRetainedCoreAssistantMetadataInDatabase(db, id, turn))()).toEqual({ note: 'retained' })
    })

    it.each(['revoked runtime', 'external write'])('revalidates a cold turn after yielding to a %s', async change => {
      const id = 'yield-during-cold-image-load'
      const { seed } = seedToolImageHistory(id)
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      const storage = createHbsHarnessStorage({
        resolveDatabase: getDb,
        runtimeAuthority: { sessionId: id, generation: getMainSessionRuntimeAuthorityGeneration(id) },
      })
      const loading = storage.loadForTurn!(id)
      expect(getDb().inTransaction).toBe(false)
      if (change === 'revoked runtime') {
        revokeMainSessionRuntimeAuthority(id, 'context_reset')
        await expect(loading).rejects.toThrow('authority_revoked')
      } else {
        const writer = new Database(getDb().name)
        try { writer.prepare('UPDATE session_image_blobs SET bytes=zeroblob(length(bytes))').run() }
        finally { writer.close() }
        await expect(loading).rejects.toThrow(/image_blob_invalid/u)
      }
    })

    it.each(['wrong bytes', 'missing owner'])('rejects a cold image with %s before dispatch', async kind => {
      const id = 'cold-integrity'
      const { seed } = seedToolImageHistory(id)
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      const db = getDb()
      if (kind === 'wrong bytes') {
        db.prepare("UPDATE session_image_blobs SET bytes = ? WHERE digest IN (SELECT digest FROM message_image_refs WHERE owner = ? AND slot_key = 'r-0')")
          .run(Buffer.from('corrupted'), id)
      } else {
        db.prepare("DELETE FROM message_image_refs WHERE owner = ? AND slot_key = 'r-0'").run(id)
      }
      await expect(createStorage().loadForTurn(id)).rejects.toThrow(/image_blob_invalid/u)
    })

    it('forks a packed live row whose immutable image entry is still inline in mixed projections', async () => {
      const { seed, content } = seedToolImageHistory('mixed-packed-fork')
      await createStorage().save(seed, null)
      const db = getDb()
      const position = sessionHistoryLineage.getSessionHistoryLineageHead(db, seed.id)
      const version = sessionHistoryLineage.readPackedSessionHistoryMessageAtPosition(db, { sessionId: seed.id, position, messageId: 'r-0' })!
      const original = sessionHistoryLineage.readSessionHistoryMessageAtPosition(db, { sessionId: seed.id, position, messageId: 'r-0' })!
      db.transaction(() => {
        db.prepare('UPDATE session_history_entries SET payload_json=? WHERE rollout_id=? AND entry_ordinal=?')
          .run(serializeSessionHistoryMessageSnapshot(original), ...version.owner)
        db.prepare('DELETE FROM history_image_refs WHERE owner=? AND slot_key=?').run(...version.owner)
      })()
      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: seed.id,
        targetSession: { id: 'mixed-child', title: 'Branch', createdAt: 100, updatedAt: 100 },
      })
      await closeDatabase()
      const session = await createStorage().loadForTurn(child.sessionId)
      expect(session!.messages.find(message => message.id === 'r-0')!.content).toEqual(content(0))
    })

    it('restores inherited image bytes on a cold open after branching', async () => {
      const { seed, content } = seedToolImageHistory('stored-image-parent')
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      const db = getDb()
      const imageId = 'r-0'
      const position = sessionHistoryLineage.getSessionHistoryLineageHead(db, seed.id)
      const { owner } = sessionHistoryLineage.readPackedSessionHistoryMessageAtPosition(db, { sessionId: seed.id, position, messageId: imageId })!
      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: seed.id,
        targetSession: { id: 'stored-image-child', title: 'Branch', createdAt: 100, updatedAt: 100 },
      }).sessionId
      expect(db.prepare('SELECT count(*) FROM message_image_refs WHERE owner=? AND slot_key=?').pluck().get(child, imageId)).toBe(1)
      await closeDatabase()

      const reopened = await createStorage().loadForTurn(child)
      expect(reopened!.contextCheckpoints).toEqual([])
      expect(reopened!.messages.find(message => message.id === imageId)!.content).toEqual(content(0))
      const reopenedDb = getDb()
      const digest = reopenedDb.prepare('SELECT digest FROM history_image_refs WHERE owner=? AND slot_key=?').pluck().get(...owner)
      reopenedDb.prepare('DELETE FROM history_image_refs WHERE owner=? AND slot_key=?').run(...owner)
      expect(reopenedDb.prepare('SELECT 1 FROM session_image_blobs WHERE digest=?').pluck().get(digest)).toBe(1)
      await closeDatabase()
      await expect(createStorage().loadForTurn(child)).rejects.toThrow(/session_image_blob_invalid/u)
    })

    it.each([true, false])('forks packed tool history without base64 expansion (sealed=%s)', async sealed => {
      const { seed, content } = seedToolImageHistory('packed-fork')
      await createStorage().save(sealed ? seed : { ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      const reads = vi.spyOn(getDb(), 'prepare')
      const branch = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: seed.id,
        targetSession: { id: 'child', title: 'Branch', createdAt: 100, updatedAt: 100 },
      })
      expect(reads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toHaveLength(sealed ? 0 : 8)
      reads.mockRestore()
      await closeDatabase()
      expect((await createStorage().load(branch.sessionId))!.messages.find(message => message.id === 'r-0')!.content).toEqual(content(0))
    })

    it('checks the inherited fingerprint when reusing an ancestor parsed during a cold turn', async () => {
      const { seed } = seedToolImageHistory('cold-packed-parent')
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: seed.id,
        targetSession: { id: 'cold-packed-child', title: 'Branch', createdAt: 100, updatedAt: 100 },
      })
      await closeDatabase()
      const db = getDb()
      const stored = db.prepare('SELECT metadata FROM messages WHERE session_id=? AND id=?').pluck().get(child.sessionId, 'r-0') as string
      const changed = stored.replace(/[a-f0-9]{64}/u, '0'.repeat(64))
      expect(changed).not.toBe(stored)
      db.prepare('UPDATE messages SET metadata=? WHERE session_id=? AND id=?').run(changed, child.sessionId, 'r-0')
      await expect(createStorage().loadForTurn(child.sessionId)).rejects.toThrow(/diverges/u)
    })

    it.each(['verified checkpoint', 'cold uncompressed'] as const)('reads each active screenshot for summarization and keeps the archived source (%s)', async mode => {
      const id = 'compact-image-window'
      const { seed, content } = seedToolImageHistory(id)
      await createStorage().save(mode === 'verified checkpoint' ? seed : { ...seed, contextCheckpoints: [] }, null)
      await closeDatabase()
      const db = getDb()
      const reads = vi.spyOn(db, 'prepare')
      const storage = createStorage()
      const summarized: HarnessModelRequest['messages'][] = []
      const core = createHarnessCore({
        storage,
        model: { async *stream() { throw new Error('unexpected sample') } },
        compactor: {
          compact: async request => {
            summarized.push(request.messages)
            return { summary: [{ type: 'text', text: 'summary' }] }
          },
        },
      })
      const result = await core.compactSession({ sessionId: id })
      expect(result.status).toBe('compacted')
      expect(summarized.flat().filter(message => message.role === 'tool').map(message => message.content))
        .toEqual(Array.from({ length: 8 }, (_, index) => content(index)))
      expect(reads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))).toHaveLength(mode === 'verified checkpoint' ? 8 : 16)
      await closeDatabase()
      const reopened = await createStorage().loadForTurn(id)
      expect(reopened!.messages.find(message => message.id === 'r-0')!.content).toEqual(content(0))
      reads.mockRestore()
    })

    it('restores user wording and images from their sources after automatic compaction, reopening and forking', async () => {
      const id = 'retained-user-reference'
      const { seed, content } = seedToolImageHistory(id)
      const reference = { ...content(9)[1]!, width: 1600, height: 896, detail: 'original' as const }
      const storage = createStorage()
      await storage.save({
        ...seed, messages: seed.messages.map(message => message.id === 'u2'
          ? { ...message, content: [...message.content, reference] } : message),
      }, null)
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        storage,
        model: { async *stream(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: 'done' }
          yield { type: 'done' }
        } },
        compactor: { async compact() { return { summary: [{ type: 'text', text: 'Prior observations' }] } } },
      })
      const events = []
      for await (const event of core.runTurn({
        sessionId: id, message: [{ type: 'text', text: 'continue' }],
        inputCapacityTokens: 200_000, autoCompactTriggerTokens: 10_000,
      })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(events.filter(event => event.type === 'context_compacted')).toHaveLength(1)
      expect(requests[0]!.messages.flatMap(m => m.content.filter(p => p.type === 'image'))).toEqual([reference])
      expect(requests[0]!.messages[0]!.content).toContainEqual({ type: 'text', text: 'first' })
      expect(requests[0]!.messages[0]!.content).toContainEqual({ type: 'text', text: 'second' })
      await closeDatabase()
      const branch = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: id,
        targetSession: { id: 'retained-user-fork', title: 'Branch', createdAt: Date.now(), updatedAt: Date.now() },
      })
      for (const sessionId of [id, branch.sessionId]) {
        await closeDatabase()
        const reopened = (await createStorage().loadForTurn(sessionId))!
        const messages = projectModelMessages(reopened, core.config)
        const images = messages.flatMap(m => m.content.filter(p => p.type === 'image'))
        expect(images).toEqual([reference])
        expect(estimateProviderImageTokens({ provider: 'openai', model: 'gpt-6.3-astra', image: images[0]! }).tokens).toBe(1680)
        expect(estimateProviderImageTokens({ provider: 'deepseek', model: 'deepseek-flash', image: images[0]! }).tokens).toBe(882)
        expect(messages[0]!.content).toEqual(requests[0]!.messages[0]!.content)
        expect(messages[0]!.content).not.toContainEqual({ type: 'text', text: 'archived' })
        expect(reopened.messages.find(message => message.id === 'r-0')!.content).toEqual(content(0))
      }
    })

    it('reads retained user text without image bytes and defers older tool images at their immutable checkpoint position', async () => {
      const id = 'cold-image-window'
      const { seed, content, messages } = seedToolImageHistory(id)
      await createStorage().save(seed, null)
      await closeDatabase()
      const db = getDb()
      const reads = vi.spyOn(db, 'prepare')
      const blobReads = () => reads.mock.calls.filter(([sql]) => sql.includes('SELECT b.bytes'))
      expect(readPriorCoreHydrationTexts(db, id)).toEqual(['first\nsecond'])
      expect(readPriorCoreHydrationTexts(db, id, 'u2')).toEqual([])
      expect(blobReads()).toHaveLength(0)
      const loaded = await createStorage().loadForTurn(id)
      const results = loaded!.messages.filter(message => message.role === 'tool')
      expect(results.map(m => Boolean(Object.getOwnPropertyDescriptor(m, 'content')?.get))).toEqual([true, true, false, false, false, false, false, false])
      expect(blobReads()).toHaveLength(6)
      const source = messages.slice(0, messages.findIndex(m => m.id === 'r-1') + 1)
      const projected = projectModelMessages({
        ...loaded!,
        metadata: { toolResultImageEvictionV1: { sourceMessageCount: source.length, sourceMessageIds: source.map(m => m.id), updatedAt: 31 } },
      }, DEFAULT_HARNESS_CONFIG)
      expect(projected.filter(m => m.role === 'tool' && m.content.some(part => part.type === 'image'))).toHaveLength(6)
      expect(projected.find(m => m.toolResult?.callId === 'c0')?.content).toContainEqual({ type: 'text', text: 'image 0' })
      expect(blobReads()).toHaveLength(6)
      expect(projectCompactionSourceMessages([results[0]!], DEFAULT_HARNESS_CONFIG)[0]?.content).toEqual(content(0))
      expect(results[0]!.content).toEqual(content(0))
      expect(blobReads()).toHaveLength(7)
      db.prepare("UPDATE session_image_blobs SET bytes = ? WHERE digest IN (SELECT digest FROM message_image_refs WHERE owner = ? AND slot_key = 'r-1')")
        .run(Buffer.from('changed'), id)
      expect(() => results[1]!.content).toThrow()
      reads.mockRestore()
    })

    it('collects stored images only after the last history reference', async () => {
      const id = 'retained-image'
      const user = textMessage('user-1', 'user', '', 10, {
        content: [{ type: 'image', name: 'sample.png', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
      })
      createOwnedSession(id)
      const input = snapshot({ sessionId: id, revision: 0, messages: [user], turn: runningTurn() })
      await createStorage().save(input, null)
      const db = getDb()
      const [message] = sessionHistoryLineage.materializeSessionHistoryRollout(db, { sessionId: id })
      await closeDatabase()
      expect(await createStorage().load(id)).toEqual(input)
      const reopened = getDb()
      expect(getMessages(id)[0]!.attachments).toBe(message!.attachments)
      trashSession(id)
      expect(reopened.prepare('SELECT bytes FROM session_image_blobs').pluck().all()).toEqual([Buffer.from('hello')])
      restoreSessionFromTrash(id)
      expect(await createStorage().load(id)).toEqual(input)
      reopened.prepare('DELETE FROM sessions WHERE id=?').run(id)
      expect(reopened.prepare('SELECT count(*) FROM session_image_blobs').pluck().get()).toBe(1)
      reopened.prepare('DELETE FROM session_history_rollouts WHERE session_id=?').run(id)
      expect(reopened.prepare('SELECT count(*) FROM session_image_blobs').pluck().get()).toBe(0)
      expect(reopened.pragma('foreign_key_check')).toEqual([])
    })

    it('rolls back an image retained by history if the paired projection cannot be inserted', async () => {
      const id = 'paired-image-rollback'
      createOwnedSession(id)
      const storage = createStorage()
      const input = snapshot({
        sessionId: id,
        revision: 0,
        turn: runningTurn(),
        messages: [textMessage('user-1', 'user', '', 10, {
          content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
        })],
      })
      const db = getDb()
      db.exec("CREATE TRIGGER reject_projection BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'projection rejected'); END")
      await expect(storage.save(input, null)).rejects.toThrow('projection rejected')
      for (const table of ['session_history_entries', 'session_image_blobs', 'message_image_refs', 'history_image_refs']) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0)
      }
      db.exec('DROP TRIGGER reject_projection')
      await storage.save(input, null)
      await closeDatabase()
      expect(await createStorage().load(id)).toEqual(input)
    })

    it('rejects damaged image bytes even after a snapshot was cached and keeps independent sessions readable', async () => {
      const id = 'corrupt-image'
      const storage = createStorage()
      createOwnedSession(id)
      const input = snapshot({
        sessionId: id,
        revision: 0,
        turn: runningTurn(),
        messages: [textMessage('user-1', 'user', '', 10, {
          content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }],
        })],
      })
      await storage.save(input, null)
      const healthy = snapshot({ sessionId: 'other', revision: 0, turn: runningTurn(), messages: [textMessage('user-1', 'user', 'ok', 10)] })
      createOwnedSession(healthy.id)
      await createStorage().save(healthy, null)
      expect(await storage.load(id)).toEqual(input)
      getDb().prepare('UPDATE session_image_blobs SET bytes=?').run(Buffer.from('other bytes'))
      await expect(storage.save({ ...input, revision: 1 }, 0)).rejects.toThrow()
      await expect(storage.load(id)).rejects.toThrow()
      expect(await storage.load(healthy.id)).toEqual(healthy)
    })

    it.each(['earlier owner', 'same batch'] as const)('retains exact tool projections through unrelated async results, reused IDs and nested attachments (%s)', async (batch) => {
      const id = 'interleaved-tool-projections'
      createOwnedSession(id)
      const storage = createStorage()
      const call = (callId: string, async = false) => ({ id: callId, name: 'test_tool', arguments: {}, argumentsJson: '{}', ...(async ? { async } : {}) })
      const nested = { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'parent', modelTurn: 1 } }
      const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: 'aW1hZ2U=' } }
      const parentCalls = [call('parent', true), ...(batch === 'same batch' ? [call('unrelated', true)] : [])]
      const messages: HarnessMessage[] = [
        textMessage('user-1', 'user', 'Interleave work.', 10),
        ...(batch === 'earlier owner' ? [{ ...textMessage('unrelated-call', 'assistant', '', 11), toolCalls: [call('unrelated', true)] }] : []),
        { ...textMessage('parent-call', 'assistant', '', 12), toolCalls: parentCalls, assistantParts: parentCalls.map(c => ({ type: 'tool_call', callId: c.id })) },
        { ...textMessage('unrelated-result', 'tool', 'Unrelated result', 13), toolResult: { callId: 'unrelated', toolName: 'test_tool', status: 'completed', isError: false } },
        { ...textMessage('child-call', 'assistant', '', 14), toolCalls: [call('child')], modelVisibility: 'history_only', metadata: nested },
        { id: 'child-result', role: 'tool', createdAt: 15, content: [{ type: 'text', text: 'Child image' }, image], toolResult: { callId: 'child', toolName: 'test_tool', status: 'completed', isError: false }, modelVisibility: 'history_only', metadata: nested },
        { ...textMessage('reused-call', 'assistant', '', 16), toolCalls: [call('unrelated')] },
        { ...textMessage('reused-result', 'tool', 'Second independent result', 17), toolResult: { callId: 'unrelated', toolName: 'test_tool', status: 'completed', isError: false } },
        { id: 'parent-result', role: 'tool', createdAt: 18, content: [{ type: 'text', text: 'Parent forwards the same image' }, image], metadata: { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: [1] }, toolResult: { callId: 'parent', toolName: 'test_tool', status: 'completed', isError: false } },
      ]
      for (let count = 1; count <= messages.length; count++) {
        const prefix = messages.slice(0, count)
        await storage.save(snapshot({
          sessionId: id,
          revision: count - 1,
          updatedAt: 10 + count,
          messages: prefix,
          turn: runningTurn(prefix.slice(1).map(message => message.id)),
        }), count === 1 ? null : count - 2)
        const projected = projectHarnessTranscriptToHbsDbMessages(id, prefix)
        const actual = getMessages(id).map(({ id: msgId, toolCalls, attachments, segments }) => ({ id: msgId, toolCalls, attachments, segments }))
        expect(actual).toEqual(projected.map(message => ({
          id: message.id,
          toolCalls: message.toolCalls ?? null,
          attachments: message.attachments ?? null,
          segments: message.segments ?? null,
        })))
      }
      await closeDatabase()
      const restored = (await storage.load(id))!
      expect(restored.messages).toEqual(messages)
      const forwarded = projectModelMessages(restored, DEFAULT_HARNESS_CONFIG).find(message => message.toolResult?.callId === 'parent')!
      expect(forwarded.content.filter(part => part.type === 'image').map(readToolSizedImageHint)).toEqual([true])
    })

    it('reuses verified text on either side of an image and detects a changed rich row', async () => {
      const id = 'mixed-indexed-image'
      createOwnedSession(id)
      const storage = createStorage()
      const messages = [
        textMessage('user-1', 'user', 'First', 10),
        textMessage('image', 'assistant', '', 11, { content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } }] }),
        textMessage('tail', 'assistant', 'Last', 12),
      ]
      await storage.save(snapshot({ sessionId: id, revision: 0, updatedAt: 12, messages, turn: runningTurn(['image', 'tail']) }), null)
      await closeDatabase()
      const fullLineage = vi.spyOn(sessionHistoryLineage, 'materializeSessionHistoryRollout')
      try {
        expect((await storage.load(id))!.messages).toEqual(messages)
        expect(fullLineage).not.toHaveBeenCalled()
        getDb().prepare('UPDATE sessions SET message_count=2 WHERE id=?').run(id)
        await expect(storage.load(id)).rejects.toThrow('durable history state')
        getDb().prepare('UPDATE sessions SET message_count=3 WHERE id=?').run(id)
        getDb().prepare("UPDATE messages SET content='changed' WHERE session_id=? AND id='image'").run(id)
        await expect(storage.load(id)).rejects.toThrow('canonical lineage')
      } finally {
        fullLineage.mockRestore()
      }
    })
  })

  describe('plain-transcript indexing, foreign-key scoping, and canonical lineage tamper checks', () => {
    it('scopes dangling references by session even when message ids match and rechecks after repair', async () => {
      const storage = createStorage()
      const seed = (id: string) => snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', id, 10)], turn: runningTurn() })
      for (const id of ['a', 'b']) {
        createOwnedSession(id)
        await storage.save(seed(id), null)
      }
      const db = getDb()
      const other = new Database(db.name)
      try {
        other.pragma('foreign_keys = OFF')
        other.exec("UPDATE hbs_harness_core_turns SET input_message_id='missing' WHERE session_id='b'")
        await expect(storage.load('b')).rejects.toThrow('foreign_key_check')
        await expect(storage.loadForTurn('a')).resolves.toMatchObject({ id: 'a' })
        const updated = (id: string) => ({ ...seed(id), revision: 1, updatedAt: 11 })
        await storage.save(updated('a'), 0)
        await expect(storage.save(updated('b'), 0)).rejects.toThrow('foreign_key_check')
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        try { expect((await storage.list()).map(item => item.id)).toEqual(['a']) }
        finally { warn.mockRestore() }
        other.pragma('foreign_keys = ON')
        other.exec("UPDATE hbs_harness_core_turns SET input_message_id='user-1' WHERE session_id='b'")
        await expect(storage.load('b')).resolves.toMatchObject({ id: 'b', revision: 0 })
        expect(db.pragma('foreign_key_check')).toEqual([])
      } finally {
        other.close()
      }
    })

    it('skips Core FK scans for draft and session metadata writes but detects an unguarded parent deletion', async () => {
      const id = 'fk-save'
      const storage = createStorage()
      createOwnedSession(id)
      const seed = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'input', 10)], turn: runningTurn() })
      await storage.save(seed, null)
      const db = getDb()
      db.prepare("UPDATE sessions SET metadata=json_set(metadata, '$.ui', 1) WHERE id=?").run(id)
      db.prepare("INSERT INTO chat_composer_drafts VALUES ('d', ?, 'session', 1, 'm', '{}', 11)").run(id)
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id, role, is_complete FROM messages
        WHERE session_id=? AND history_sequence<=? ORDER BY history_sequence`).all(id, 1)
      expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringContaining('COVERING INDEX idx_messages_history_identity') }))
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_messages_session'").get()).toBeUndefined()
      const pragmas = vi.spyOn(db, 'pragma')
      const statements = vi.spyOn(db, 'prepare')
      try {
        await storage.save({ ...seed, revision: 1, updatedAt: 11 }, 0)
        expect(pragmas.mock.calls.filter(([query]) => query.includes('foreign_key_check'))).toEqual([])
        expect(statements.mock.calls.filter(([query]) => query.includes('foreign_key_check'))).toEqual([])
        db.pragma('foreign_keys=OFF')
        db.prepare('DELETE FROM messages WHERE session_id=?').run(id)
        db.pragma('foreign_keys=ON')
        await expect(storage.save({ ...seed, revision: 2, updatedAt: 12 }, 1)).rejects.toThrow('foreign_key_check')
      } finally {
        pragmas.mockRestore()
        statements.mockRestore()
      }
    })

    it('checks equal-sized text, shared sources, row replacement and rollback on a fresh connection', async () => {
      const id = 'indexed-text'
      const text = '\uFEFF中文\0"\\😀'
      const other = text.replace('中', '复')
      createOwnedSession(id)
      const input = snapshot({
        sessionId: id,
        revision: 0,
        updatedAt: 13,
        messages: [
          textMessage('u1', 'user', text, 10),
          textMessage('a1', 'assistant', text, 11),
          textMessage('u2', 'user', other, 12),
          textMessage('a2', 'assistant', text, 13),
        ],
        turns: [0, 1].map(i => ({
          id: `t${i}`,
          inputMessageId: `u${i + 1}`,
          assistantMessageId: `a${i + 1}`,
          outputMessageIds: [`a${i + 1}`],
          startedAt: 10 + 2 * i,
          completedAt: 11 + 2 * i,
          status: 'completed',
        })),
      })
      await createStorage().save(input, null)
      await closeDatabase()
      const db = getDb()
      const read = () => db.transaction(() => plainTranscript.readPlainTranscript(db, id))()
      const readSuffix = (ids: readonly string[] = ['u1', 'a1']) =>
        db.transaction(() => plainTranscript.readVerifiedRecoverySuffix(db, id, ids))()
      expect(read()).toEqual(input.messages)
      expect(readSuffix()).toEqual({
        prefix: [{ id: 'u1', role: 'user', createdAt: 10 }, { id: 'a1', role: 'assistant', createdAt: 11 }],
        messages: input.messages.slice(2),
        messageCount: 4,
        visibleMessageCount: 4,
      })
      expect(readSuffix(['u1', 'old-assistant'])).toBeUndefined()
      expect(db.prepare('SELECT count(*) FROM session_history_plain_pairs WHERE text_row IS NOT NULL').pluck().get()).toBe(2)
      const mutate = db.prepare("UPDATE messages SET content='changed' WHERE session_id=? AND id='u1'")
      expect(() => db.transaction(() => {
        mutate.run(id)
        expect(read()).toBeUndefined()
        expect(readSuffix()).toBeUndefined()
        throw new Error('rollback')
      })()).toThrow('rollback')
      expect(read()).toEqual(input.messages)
      expect(readSuffix()?.messages).toEqual(input.messages.slice(2))
      await expect(createStorage().load(id)).resolves.toEqual(input)
      const external = new Database(db.name)
      try {
        external.pragma('recursive_triggers=OFF')
        external.prepare(`INSERT OR REPLACE INTO messages (id,session_id,role,content,timestamp,history_sequence,metadata)
          SELECT id,session_id,role,'replaced',timestamp,history_sequence,metadata FROM messages
          WHERE session_id=? AND id='a1'`).run(id)
      } finally {
        external.close()
      }
      expect(read()).toBeUndefined()
      expect(readSuffix()).toBeUndefined()
      await expect(createStorage().load(id)).rejects.toThrow('canonical lineage')
    })

    it('rechecks indexed history after schema changes and rejects a forged text reference', async () => {
      const id = 'indexed-rebuild'
      createOwnedSession(id)
      const input = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'body', 10)], turn: runningTurn() })
      await createStorage().save(input, null)
      const db = getDb()
      db.exec('VACUUM')
      await expect(createStorage().load(id)).resolves.toEqual(input)
      expect(db.transaction(() => plainTranscript.readPlainTranscript(db, id))()).toEqual(input.messages)
      const certificate = db.prepare('SELECT * FROM session_history_plain_pairs').get() as Record<string, unknown>
      db.exec('DELETE FROM session_history_plain_pairs')
      expect(db.prepare(`INSERT INTO session_history_plain_pairs VALUES
        (@message_row,@entry_row,@schema_cookie,@session_id,@text_size,@text_row,@message_id,@role,@created_at)`).run({
        ...certificate,
        text_row: -1,
      }).changes).toBe(0)
      await expect(createStorage().load(id)).resolves.toEqual(input)
      db.exec('DROP TRIGGER invalidate_plain_entry_row_UPDATE')
      db.prepare("UPDATE session_history_entries SET payload_json='{}' WHERE message_id='user-1'").run()
      await closeDatabase()
      await expect(createStorage().load(id)).rejects.toThrow('integrity')
    })

    it('fails closed for legacy ownership and malformed canonical envelopes', async () => {
      createOwnedSession('legacy-session', 'legacy')
      const storage = createStorage()

      await expect(storage.load('legacy-session')).rejects.toThrow('harness_session_transcript_owner_mismatch')
      await expect(storage.save(snapshot({ sessionId: 'legacy-session', revision: 0, messages: [] }), null))
        .rejects.toThrow('harness_session_transcript_owner_mismatch')

      createOwnedSession('core-session')
      const user = textMessage('user-1', 'user', 'hello', 10)
      await storage.save(snapshot({ revision: 0, messages: [user], turn: runningTurn() }), null)
      getDb().prepare("UPDATE messages SET metadata = '{\"forged\":true}' WHERE session_id = 'core-session' AND id = 'user-1'").run()

      await expect(storage.load('core-session')).rejects.toThrow('Core message projection diverges from its canonical lineage')
    })

    it('rejects a derived read model forged together with its canonical lineage', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'authoritative', 10)
      await storage.save(snapshot({ revision: 0, messages: [user], turn: runningTurn() }), null)

      const row = getMessages('core-session')[0]!
      if (row.historySequence === undefined) throw new Error('missing test history sequence')
      const forged = { ...row, content: 'forged projection' }
      sessionHistoryLineage.appendSessionHistoryMessageSnapshot(getDb(), {
        sessionId: 'core-session',
        message: { ...forged, historySequence: row.historySequence, isComplete: true },
      })
      getDb().prepare('UPDATE messages SET content = ? WHERE session_id = ? AND id = ?').run(forged.content, 'core-session', 'user-1')

      await expect(storage.load('core-session')).rejects.toThrow('Core message read model diverges from its authoritative envelope')
    })

    it('does not disguise durable transcript rows as an uninitialized Core session', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'durable', 10)
      await storage.save(snapshot({ revision: 0, messages: [user], turn: runningTurn() }), null)

      getDb().prepare(`DELETE FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?`).run('core-session')

      expect(getMessages('core-session')).toHaveLength(1)
      await expect(storage.load('core-session')).rejects.toThrow('Uninitialized Core session has non-empty durable history')
      await expect(storage.list()).rejects.toThrow('Uninitialized Core session has non-empty durable history')
    })
  })
})

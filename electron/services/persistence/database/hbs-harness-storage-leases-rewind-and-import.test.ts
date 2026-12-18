// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  HarnessSessionImportConflictError,
  planHarnessSessionLivePrefixBranch,
  planHarnessSessionRegenerate,
  type HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'

import { closeDatabase, getDb, getMessages, getSessionHistoryRevision } from './app-database'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'
import {
  HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
  HbsHarnessStorageOperationConflictError,
  issueHbsHarnessSourceRevisionToken,
  readVerifiedCoreDispatchBoundaryInDatabase,
} from './hbs-harness-storage'
import {
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from './hbs-harness-storage-schema'
import {
  beginSessionHistoryRewind,
  replaceLatestSessionUserTurn,
  undoSessionHistoryRewind,
} from './session-history-rewind'
import {
  createOwnedSession,
  createStorage,
  durableRows,
  seedToolImageHistory,
  setupHarnessStorageTestLifecycle,
  snapshot,
  textMessage,
  withSessionOperationLease,
} from './test-support/harness-storage-harness'

describe('HbsHarnessStorage operation leases, history rewind, and import CAS', () => {
  setupHarnessStorageTestLifecycle(storageRoot)

  describe('operation admission leases', () => {
    it('blocks an unassigned first save behind history mutation and permits it after release', async () => {
      const sessionId = 'history-owned-unassigned'
      createOwnedSession(sessionId, 'unassigned_v1')
      const storage = createStorage()
      await expect(storage.load(sessionId)).resolves.toBeNull()
      const initial = snapshot({ sessionId, revision: 0, messages: [] })

      await withSessionOperationLease(sessionId, 'history_mutation', async () => {
        await expect(storage.save(initial, null)).rejects.toMatchObject({
          name: HbsHarnessStorageOperationConflictError.name,
          code: HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
          sessionId,
          activeOwner: 'history_mutation',
          message: HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
        })
        expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('unassigned_v1')
        expect(durableRows(sessionId)).toMatchObject({
          session: { messageCount: 0 },
          state: undefined,
          messages: [],
          turns: [],
          checkpoints: [],
          history: { revision: 0, nextSequence: 1 },
          entries: [],
        })
      })

      await expect(storage.save(initial, null)).resolves.toBeUndefined()
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('core_v1')
    })

    it('allows a Core save under its already-held chat dispatch lease', async () => {
      const sessionId = 'chat-owned-unassigned'
      createOwnedSession(sessionId, 'unassigned_v1')
      const storage = createStorage()
      const initial = snapshot({ sessionId, revision: 0, messages: [] })

      await withSessionOperationLease(sessionId, 'chat_dispatch', async () => {
        await expect(storage.save(initial, null)).resolves.toBeUndefined()
      })

      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('core_v1')
      await expect(storage.load(sessionId)).resolves.toEqual(initial)
    })

    it.each([
      {
        label: 'default Core save behind manual compaction',
        sessionId: 'manual-compaction-core',
        saveOperationOwner: undefined,
        heldOwner: 'manual_context_compaction' as const,
        expectedActiveOwner: 'manual_context_compaction' as const,
      },
      {
        label: 'declared manual compaction owner without a lease',
        sessionId: 'manual-compaction-owner-missing',
        saveOperationOwner: 'manual_context_compaction' as const,
        heldOwner: null,
        expectedActiveOwner: null,
      },
      {
        label: 'manual compaction storage borrowing a chat dispatch lease',
        sessionId: 'manual-compaction-owner-chat',
        saveOperationOwner: 'manual_context_compaction' as const,
        heldOwner: 'chat_dispatch' as const,
        expectedActiveOwner: 'chat_dispatch' as const,
      },
    ])('rejects $label with operation conflict', async ({ sessionId, saveOperationOwner, heldOwner, expectedActiveOwner }) => {
      createOwnedSession(sessionId)
      const initial = snapshot({ sessionId, revision: 0, messages: [] })
      await createStorage().save(initial, null)
      const targetStorage = createStorage(saveOperationOwner ? { saveOperationOwner } : {})
      const attempt = async () => {
        await expect(targetStorage.save(snapshot({ sessionId, revision: 1, messages: [] }), 0)).rejects.toMatchObject({
          code: HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
          sessionId,
          activeOwner: expectedActiveOwner,
        })
      }

      if (heldOwner) await withSessionOperationLease(sessionId, heldOwner, attempt)
      else await attempt()

      await expect(targetStorage.load(sessionId)).resolves.toEqual(initial)
    })

    it('allows a Core checkpoint save under its matching manual compaction lease', async () => {
      const sessionId = 'manual-compaction-owner-core'
      createOwnedSession(sessionId)
      const initial = snapshot({ sessionId, revision: 0, messages: [] })
      await createStorage().save(initial, null)
      const storage = createStorage({ saveOperationOwner: 'manual_context_compaction' })
      const compacted = snapshot({
        sessionId,
        revision: 1,
        messages: [],
        checkpoints: [{
          id: 'manual-checkpoint-1',
          createdAt: 11,
          sourceMessageCount: 0,
          sourceMessageIds: [],
          summary: [{ type: 'text', text: 'stable summary' }],
          estimatedTokensBefore: 100,
          estimatedTokensAfter: 40,
        }],
      })

      await withSessionOperationLease(sessionId, 'manual_context_compaction', async () => {
        await expect(storage.save(compacted, 0)).resolves.toBeUndefined()
      })
      await expect(storage.load(sessionId)).resolves.toEqual(compacted)
    })

    it('preserves controlled Core recovery under its matching history mutation lease', async () => {
      const sessionId = 'history-mutation-owner-core'
      createOwnedSession(sessionId)
      const initial = snapshot({ sessionId, revision: 0, messages: [] })
      await createStorage().save(initial, null)
      const recoveryStorage = createStorage({ saveOperationOwner: 'history_mutation' })
      const recovered = snapshot({ sessionId, revision: 1, messages: [] })

      await withSessionOperationLease(sessionId, 'history_mutation', async () => {
        await expect(recoveryStorage.save(recovered, 0)).resolves.toBeUndefined()
      })
      await expect(recoveryStorage.load(sessionId)).resolves.toEqual(recovered)
    })
  })

  describe('history rewrites and rewind/undo', () => {
    it('atomically rewrites an edited Core user tail under the history mutation lease', async () => {
      const sessionId = 'history-rewrite-edit-core'
      createOwnedSession(sessionId)
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'before', 10)
      const assistant = textMessage('assistant-1', 'assistant', 'answer', 11)
      const completedTurn: HarnessTurnSnapshot = {
        id: 'turn-1',
        status: 'completed',
        startedAt: 10,
        completedAt: 11,
        inputMessageId: user.id,
        assistantMessageId: assistant.id,
        outputMessageIds: [assistant.id],
        runtimeId: 'runtime-1',
        modelId: 'model-1',
      }
      const initial = snapshot({ sessionId, revision: 0, messages: [user, assistant], turn: completedTurn })
      await storage.save(initial, null)
      const rewritten = snapshot({ sessionId, revision: 1, updatedAt: 20, messages: [textMessage(user.id, 'user', 'after', 20)] })
      const historyStorage = createStorage({ saveOperationOwner: 'history_mutation' })

      await expect(storage.rewriteSessionHistory({
        snapshot: rewritten,
        expectedRevision: initial.revision,
        retainedMessageCount: rewritten.messages.length,
        operation: 'edit_resend',
        boundaryMessageId: user.id,
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        code: HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
        sessionId,
        activeOwner: null,
      })

      await withSessionOperationLease(sessionId, 'history_mutation', async () => {
        await expect(historyStorage.rewriteSessionHistory({
          snapshot: rewritten,
          expectedRevision: initial.revision,
          retainedMessageCount: rewritten.messages.length,
          operation: 'edit_resend',
          boundaryMessageId: user.id,
          signal: new AbortController().signal,
        })).resolves.toBeUndefined()
      })

      await expect(storage.load(sessionId)).resolves.toEqual(rewritten)
      expect(getMessages(sessionId)).toMatchObject([{ id: user.id, role: 'user', content: 'after', historySequence: 1 }])
      expect(durableRows(sessionId)).toMatchObject({ history: { revision: 2, nextSequence: 2 }, turns: [] })
    })

    it('rolls back every Core history projection when a rewrite fails', async () => {
      const sessionId = 'history-rewrite-rollback-core'
      createOwnedSession(sessionId)
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'question', 10)
      const assistant = textMessage('assistant-1', 'assistant', 'answer', 11)
      const initial = snapshot({
        sessionId,
        revision: 0,
        messages: [user, assistant],
        turn: {
          id: 'turn-1',
          status: 'completed',
          startedAt: 10,
          completedAt: 11,
          inputMessageId: user.id,
          assistantMessageId: assistant.id,
          outputMessageIds: [assistant.id],
        },
      })
      await storage.save(initial, null)
      getDb().exec(`
        CREATE TRIGGER reject_core_history_rewrite
        BEFORE UPDATE OF revision ON ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
        WHEN NEW.session_id = '${sessionId}' AND NEW.revision = 1
        BEGIN SELECT RAISE(ABORT, 'forced history rewrite failure'); END;
      `)
      const rewritten = snapshot({ sessionId, revision: 1, updatedAt: 20, messages: [user] })
      const historyStorage = createStorage({ saveOperationOwner: 'history_mutation' })

      await withSessionOperationLease(sessionId, 'history_mutation', async () => {
        await expect(historyStorage.rewriteSessionHistory({
          snapshot: rewritten,
          expectedRevision: initial.revision,
          retainedMessageCount: rewritten.messages.length,
          operation: 'regenerate',
          boundaryMessageId: assistant.id,
          signal: new AbortController().signal,
        })).rejects.toThrow('forced history rewrite failure')
      })

      await expect(storage.load(sessionId)).resolves.toEqual(initial)
      expect(durableRows(sessionId)).toMatchObject({
        history: { revision: 1, nextSequence: 3 },
        turns: [{ turn_id: 'turn-1' }],
      })
    })

    it.each([
      ['turn', 'Harness history rewrite must preserve the exact retained turns.'],
      ['checkpoint', 'Harness history rewrite must preserve the exact retained checkpoints.'],
    ] as const)('rejects a rewrite that omits retained Core %s state', async (omittedState, expectedError) => {
      const sessionId = `history-rewrite-missing-${omittedState}`
      createOwnedSession(sessionId)
      const storage = createStorage()
      const user1 = textMessage(`${sessionId}-user-1`, 'user', 'first question', 10)
      const assistant1 = textMessage(`${sessionId}-assistant-1`, 'assistant', 'first answer', 11)
      const user2 = textMessage(`${sessionId}-user-2`, 'user', 'second question', 12)
      const assistant2 = textMessage(`${sessionId}-assistant-2`, 'assistant', 'second answer', 13)
      const turn1: HarnessTurnSnapshot = {
        id: `${sessionId}-turn-1`,
        status: 'completed',
        startedAt: 10,
        completedAt: 11,
        inputMessageId: user1.id,
        assistantMessageId: assistant1.id,
        outputMessageIds: [assistant1.id],
      }
      const turn2: HarnessTurnSnapshot = {
        id: `${sessionId}-turn-2`,
        status: 'completed',
        startedAt: 12,
        completedAt: 13,
        inputMessageId: user2.id,
        assistantMessageId: assistant2.id,
        outputMessageIds: [assistant2.id],
      }
      const checkpoint = {
        id: `${sessionId}-checkpoint-1`,
        createdAt: 11,
        sourceMessageCount: 2,
        sourceMessageIds: [user1.id, assistant1.id],
        summary: [{ type: 'text' as const, text: 'first turn summary' }],
        estimatedTokensBefore: 20,
        estimatedTokensAfter: 5,
      }
      const initial = snapshot({
        sessionId,
        revision: 0,
        messages: [user1, assistant1, user2, assistant2],
        turns: [turn1, turn2],
        checkpoints: [checkpoint],
      })
      await storage.save(initial, null)
      const craftedRewrite = snapshot({
        sessionId,
        revision: 1,
        updatedAt: 20,
        messages: [user1, assistant1, user2],
        turns: omittedState === 'turn' ? [] : [turn1],
        checkpoints: omittedState === 'checkpoint' ? [] : [checkpoint],
      })
      const historyStorage = createStorage({ saveOperationOwner: 'history_mutation' })

      await withSessionOperationLease(sessionId, 'history_mutation', async () => {
        await expect(historyStorage.rewriteSessionHistory({
          snapshot: craftedRewrite,
          expectedRevision: initial.revision,
          retainedMessageCount: craftedRewrite.messages.length,
          operation: 'regenerate',
          boundaryMessageId: assistant2.id,
          signal: new AbortController().signal,
        })).rejects.toThrow(expectedError)
      })

      await expect(storage.load(sessionId)).resolves.toEqual(initial)
      expect(durableRows(sessionId)).toMatchObject({
        session: { messageCount: 4 },
        history: { revision: 1, nextSequence: 5 },
        turns: [{ turn_id: turn1.id }, { turn_id: turn2.id }],
        checkpoints: [{ checkpoint_id: checkpoint.id }],
      })
    })

    it('replaces the latest user after a checkpoint without reading historical image bytes, and restores compact sampling IDs', async () => {
      const id = 'rewind-tool-images'
      const { seed } = seedToolImageHistory(id)
      const user = textMessage('user-with-an-identity-long-enough-to-compact-the-sampling-prefix', 'user', 'replace this', 31)
      const answer = textMessage('last-answer', 'assistant', 'ok', 32)
      const samplingCheckpoint = {
        requestId: 'last-request',
        messageIds: [...seed.messages.map(message => message.id), user.id],
        contextCheckpointIds: ['cp'],
        modelTurn: 1,
        attempt: 1,
      }
      const complete = {
        ...seed,
        updatedAt: 32,
        messages: [...seed.messages, user, answer],
        turns: [...seed.turns, {
          id: 'last-turn',
          status: 'completed' as const,
          inputMessageId: user.id,
          outputMessageIds: [answer.id],
          assistantMessageId: answer.id,
          startedAt: 31,
          completedAt: 32,
          samplingCheckpoint,
        }],
      }
      await createStorage().save(complete, null)
      const db = getDb()
      const sql = vi.spyOn(db, 'prepare')
      const changed = replaceLatestSessionUserTurn({ sessionId: id, userMessageId: user.id })
      try {
        expect(sql.mock.calls.filter(([query]) => query.includes('SELECT b.bytes'))).toEqual([])
        const raw = db.prepare('SELECT auxiliary_json FROM session_history_rewinds WHERE session_id=?').pluck().get(id) as string
        expect(JSON.parse(raw).coreState.turns.at(-1).samplingCheckpoint).toMatchObject({
          hbsSamplingMessagePrefixV1: { count: samplingCheckpoint.messageIds.length },
        })
        expect(raw).not.toContain('"messageIds"')
        expect(db.transaction(() => readVerifiedCoreDispatchBoundaryInDatabase(db, id))()).toBe(2)
      } finally {
        sql.mockRestore()
      }
      await closeDatabase()
      undoSessionHistoryRewind({
        sessionId: id,
        rewindId: changed.rewindStatus.pending!.rewindId,
        expectedHistoryRevision: changed.historyRevision,
      })
      const restored = await createStorage().load(id)
      expect(restored?.messages).toEqual(complete.messages)
      expect(restored?.turns).toEqual(complete.turns)
    })

    it('publishes an uncompressed rewind only after commit and detects a later projection change', async () => {
      const id = 'rewind-committed-image-history'
      const { seed } = seedToolImageHistory(id)
      await createStorage().save({ ...seed, contextCheckpoints: [] }, null)
      const db = getDb()
      const replace = () => replaceLatestSessionUserTurn({ sessionId: id, userMessageId: 'u2' })
      expect(() => db.transaction(() => {
        replace()
        throw new Error('rollback rewind')
      })()).toThrow('rollback rewind')
      expect((await createStorage().loadForTurn(id))?.messages.at(-1)?.id).toBe('final')

      replace()
      const reads = vi.spyOn(db, 'prepare')
      try {
        expect((await createStorage().loadForTurn(id))?.messages.map(message => message.id)).toEqual(['u1', 'a1'])
        expect(reads.mock.calls.some(([sql]) => sql.includes('ORDER BY entry_ordinal'))).toBe(false)
        db.prepare("UPDATE messages SET content='changed externally' WHERE session_id=? AND id='u1'").run(id)
        await expect(createStorage().loadForTurn(id)).rejects.toThrow()
      } finally {
        reads.mockRestore()
      }
    })

    it('stores compact sampling boundaries and preserves exact IDs through reopen, fork and undo', async () => {
      const sessionId = 'sampling-history-source'
      createOwnedSession(sessionId)
      const messages = Array.from({ length: 16 }, (_, index) => textMessage(
        `message-${index}-session-identifier`,
        index % 2 === 0 ? 'user' : 'assistant',
        `body ${index}`,
        index + 1,
      ))
      const turns: HarnessTurnSnapshot[] = Array.from({ length: 8 }, (_, index) => {
        const user = messages[index * 2]!
        const assistant = messages[index * 2 + 1]!
        return {
          id: `sampling-turn-${index}`,
          status: 'completed',
          startedAt: user.createdAt,
          completedAt: assistant.createdAt,
          inputMessageId: user.id,
          assistantMessageId: assistant.id,
          outputMessageIds: [assistant.id],
          samplingCheckpoint: {
            requestId: `sampling-request-${index}`,
            messageIds: messages.slice(0, index * 2 + 1).map(message => message.id),
            contextCheckpointIds: [],
            modelTurn: 1,
            attempt: 1,
          },
        }
      })
      await createStorage().save({
        schemaVersion: 1,
        id: sessionId,
        revision: 0,
        createdAt: 1,
        updatedAt: 16,
        messages,
        turns,
        contextCheckpoints: [],
      }, null)
      const sampling = getDb().prepare(`SELECT sampling_checkpoint_json FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
        WHERE session_id = ? ORDER BY turn_ordinal`).pluck().all(sessionId) as string[]
      expect(JSON.parse(sampling[0]!)).toHaveProperty('messageIds')
      expect(JSON.parse(sampling.at(-1)!)).not.toHaveProperty('messageIds')
      expect(sampling.at(-1)!.length).toBeLessThan(JSON.stringify(turns.at(-1)!.samplingCheckpoint).length)
      await closeDatabase()
      expect((await createStorage().load(sessionId))?.turns).toEqual(turns)

      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: sessionId,
        throughMessageId: messages[11]!.id,
        targetSession: { id: 'sampling-history-child', title: 'Child', createdAt: 17, updatedAt: 17 },
      })
      expect((await createStorage().load(child.sessionId))?.turns).toEqual(turns.slice(0, 6))
      const rewind = beginSessionHistoryRewind({
        sessionId: child.sessionId,
        userMessageId: messages[6]!.id,
        requestId: 'sampling-history-rewind',
        expectedHistoryRevision: getSessionHistoryRevision(child.sessionId),
      })
      expect((await createStorage().load(child.sessionId))?.turns).toEqual(turns.slice(0, 3))
      undoSessionHistoryRewind({
        sessionId: child.sessionId,
        rewindId: rewind.rewindStatus.pending!.rewindId,
        expectedHistoryRevision: rewind.historyRevision,
      })
      await closeDatabase()
      expect((await createStorage().load(child.sessionId))?.turns).toEqual(turns.slice(0, 6))
    })
  })

  describe('importSession source_revision CAS', () => {
    it('keeps historical import-token prefix hashes byte-compatible across chunk boundaries', () => {
      const messages = [
        textMessage('u', 'user', '文'.repeat(16_383) + '😀\n"\\', 1),
        textMessage('a', 'assistant', '', 2, {
          content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'ABCD'.repeat(50_000) } }],
        }),
      ]
      const token = issueHbsHarnessSourceRevisionToken({ sourceSessionId: 'test', messages })
      expect(JSON.parse(Buffer.from(token, 'base64url').toString('utf8')).prefixDigest)
        .toBe(createHash('sha256').update(JSON.stringify(messages)).digest('hex'))
    })

    it('imports a forked prefix even after the parent appends later turns, and rejects when the parent rewinds the prefix or target exists', async () => {
      const storage = createStorage()
      createOwnedSession('source-parent', 'core_v1')
      createOwnedSession('child-target-1', 'unassigned_v1')
      createOwnedSession('child-target-2', 'unassigned_v1')

      await storage.save({
        schemaVersion: 1,
        id: 'source-parent',
        revision: 0,
        createdAt: 1,
        updatedAt: 2,
        messages: [
          textMessage('u1', 'user', 'Initial parent question', 1),
          textMessage('a1', 'assistant', 'Initial parent answer', 2),
        ],
        turns: [{
          id: 't1',
          status: 'completed',
          startedAt: 1,
          completedAt: 2,
          inputMessageId: 'u1',
          assistantMessageId: 'a1',
          outputMessageIds: ['a1'],
        }],
        contextCheckpoints: [],
      }, null)

      const initialLoaded = (await storage.load('source-parent'))!
      const branched = planHarnessSessionLivePrefixBranch({
        snapshot: initialLoaded,
        targetSessionId: 'child-target-1',
        createdAt: 5,
      })
      const token = issueHbsHarnessSourceRevisionToken({
        sourceSessionId: 'source-parent',
        messages: branched.snapshot.messages,
      })

      await storage.save({
        ...initialLoaded,
        revision: initialLoaded.revision + 1,
        updatedAt: 10,
        messages: [
          ...initialLoaded.messages,
          textMessage('u2', 'user', 'Follow-up turn', 9),
          textMessage('a2', 'assistant', 'Follow-up answer', 10),
        ],
        turns: [
          ...initialLoaded.turns,
          { id: 't2', status: 'completed', startedAt: 9, completedAt: 10, inputMessageId: 'u2', assistantMessageId: 'a2', outputMessageIds: ['a2'] },
        ],
      }, initialLoaded.revision)

      const importSignal = new AbortController().signal
      await storage.importSession({
        snapshot: branched.snapshot,
        expectedSource: { kind: 'source_revision', token },
        signal: importSignal,
      })
      const imported = (await storage.load('child-target-1'))!
      expect(imported.id).toBe('child-target-1')
      expect(imported.messages.map((m) => m.id)).toEqual(['u1', 'a1'])

      await expect(storage.importSession({
        snapshot: branched.snapshot,
        expectedSource: { kind: 'absent' },
        signal: importSignal,
      })).rejects.toThrow(HarnessSessionImportConflictError)

      const latestParent = (await storage.load('source-parent'))!
      const regeneratePlan = planHarnessSessionRegenerate({
        snapshot: latestParent,
        boundaryMessageId: 'a1',
        updatedAt: 20,
        signal: new AbortController().signal,
      })
      await withSessionOperationLease('source-parent', 'history_mutation', () => {
        createStorage({ saveOperationOwner: 'history_mutation' }).rewriteSessionHistoryTransaction(regeneratePlan)
      })

      const branched2 = planHarnessSessionLivePrefixBranch({
        snapshot: initialLoaded,
        targetSessionId: 'child-target-2',
        createdAt: 25,
      })
      await expect(storage.importSession({
        snapshot: branched2.snapshot,
        expectedSource: { kind: 'source_revision', token },
        signal: importSignal,
      })).rejects.toMatchObject({ reason: 'source_revision_mismatch' })
    })
  })
})

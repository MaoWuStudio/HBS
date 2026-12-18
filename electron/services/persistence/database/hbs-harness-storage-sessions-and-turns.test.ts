// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  createHarnessCore,
  HarnessStorageConflictError,
  type HarnessMessage,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getSessionById,
  getSessionHistoryRevision,
  trashSession,
} from './app-database'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import {
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from './hbs-harness-storage-schema'
import {
  createOwnedSession,
  createStorage,
  durableRows,
  reserveSessionForSelectionAi,
  runningTurn,
  setupHarnessStorageTestLifecycle,
  snapshot,
  textMessage,
} from './test-support/harness-storage-harness'

describe('HbsHarnessStorage sessions, ownership, cadence, and live turns', () => {
  setupHarnessStorageTestLifecycle(storageRoot)

  describe('session ownership, claiming, and product guards', () => {
    it('claims an explicit unassigned session only with its first valid Core save', async () => {
      createOwnedSession('unassigned-session', 'unassigned_v1')
      const storage = createStorage()

      await expect(storage.load('unassigned-session')).resolves.toBeNull()
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'unassigned-session')).toBe('unassigned_v1')

      await expect(storage.save(snapshot({
        sessionId: 'unassigned-session',
        revision: 1,
        messages: [],
      }), null)).rejects.toThrow('does not follow the expected revision')
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'unassigned-session')).toBe('unassigned_v1')

      const initial = snapshot({ sessionId: 'unassigned-session', revision: 0, messages: [] })
      await expect(storage.save(initial, null)).resolves.toBeUndefined()
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'unassigned-session')).toBe('core_v1')
      await expect(storage.load('unassigned-session')).resolves.toEqual(initial)
    })

    it('rejects an unprofiled unassigned session before its first Core claim', async () => {
      const sessionId = 'unprofiled-unassigned-session'
      createSession({
        id: sessionId,
        title: sessionId,
        createdAt: 1,
        updatedAt: 1,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      const storage = createStorage()

      await expect(storage.save(snapshot({ sessionId, revision: 0, messages: [] }), null))
        .rejects.toThrow('hbs_harness_core_session_profile_required')
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('unassigned_v1')
      expect(durableRows(sessionId).state).toBeUndefined()
    })

    it.each([
      ['trashed', (sessionId: string) => { trashSession(sessionId) }, 'hbs_harness_core_product_session_trashed'],
      ['Selection AI-reserved', reserveSessionForSelectionAi, 'hbs_harness_core_product_session_reserved'],
    ] as const)(
      'rejects the first Core save for a %s product session before claiming its owner',
      async (_label, blockSession, expectedError) => {
        const sessionId = 'blocked-unassigned-session'
        createOwnedSession(sessionId, 'unassigned_v1')
        blockSession(sessionId)
        const storage = createStorage()
        const user = textMessage('user-1', 'user', 'hello', 10)

        await expect(storage.save(snapshot({ sessionId, revision: 0, messages: [user], turn: runningTurn() }), null))
          .rejects.toThrow(expectedError)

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
      },
    )

    it.each([
      ['trashed', (sessionId: string) => { trashSession(sessionId) }, 'hbs_harness_core_product_session_trashed'],
      ['Selection AI-reserved', reserveSessionForSelectionAi, 'hbs_harness_core_product_session_reserved'],
    ] as const)(
      'rejects a subsequent Core save after the product session becomes %s',
      async (_label, blockSession, expectedError) => {
        const sessionId = 'blocked-core-session'
        createOwnedSession(sessionId)
        const storage = createStorage()
        const user = textMessage('user-1', 'user', 'hello', 10)
        await storage.save(snapshot({ sessionId, revision: 0, messages: [user], turn: runningTurn() }), null)
        const before = durableRows(sessionId)
        blockSession(sessionId)

        const answer = textMessage('assistant-1', 'assistant', 'world', 11)
        await expect(storage.save(snapshot({
          sessionId,
          revision: 1,
          messages: [user, answer],
          turn: runningTurn(['assistant-1']),
        }), 0)).rejects.toThrow(expectedError)

        expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('core_v1')
        expect(durableRows(sessionId)).toEqual(before)
      },
    )

    it('derives the normal first-user title without replacing a deliberate product title', async () => {
      createOwnedSession('draft-title-session', 'unassigned_v1', 'New Chat')
      createOwnedSession('custom-title-session', 'unassigned_v1', 'Pinned route')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', '  Where is radiology?  ', 10)

      await storage.save(snapshot({ sessionId: 'draft-title-session', revision: 0, messages: [user], turn: runningTurn() }), null)
      await storage.save(snapshot({ sessionId: 'custom-title-session', revision: 0, messages: [user], turn: runningTurn() }), null)

      expect(getSessionById('draft-title-session')?.title).toBe('Where is radiology?')
      expect(getSessionById('custom-title-session')?.title).toBe('Pinned route')
    })

    it('rolls the Core claim and transcript back when first-user title projection fails', async () => {
      createOwnedSession('title-rollback-session', 'unassigned_v1', '新对话')
      const storage = createStorage()
      getDb().exec(`
        CREATE TRIGGER reject_first_core_title
        BEFORE UPDATE OF title ON sessions
        WHEN OLD.id = 'title-rollback-session'
        BEGIN SELECT RAISE(ABORT, 'forced title failure'); END;
      `)
      const user = textMessage('user-1', 'user', 'Navigate to imaging.', 10)

      await expect(storage.save(snapshot({
        sessionId: 'title-rollback-session',
        revision: 0,
        messages: [user],
        turn: runningTurn(),
      }), null)).rejects.toThrow('forced title failure')

      expect(getSessionById('title-rollback-session')).toMatchObject({ title: '新对话', messageCount: 0 })
      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'title-rollback-session')).toBe('unassigned_v1')
      expect(durableRows('title-rollback-session')).toMatchObject({
        state: undefined,
        messages: [],
        turns: [],
        history: { revision: 0, nextSequence: 1 },
        entries: [],
      })
    })

    it('rolls back the Core owner claim when the first save fails later in the transaction', async () => {
      createOwnedSession('unassigned-session', 'unassigned_v1')
      const storage = createStorage()
      await expect(storage.load('unassigned-session')).resolves.toBeNull()
      getDb().exec(`
        CREATE TRIGGER reject_initial_harness_turn
        BEFORE INSERT ON ${HBS_HARNESS_CORE_TURNS_TABLE}
        BEGIN SELECT RAISE(ABORT, 'forced initial failure'); END;
      `)
      const user = textMessage('user-1', 'user', 'hello', 10)

      await expect(storage.save(snapshot({
        sessionId: 'unassigned-session',
        revision: 0,
        messages: [user],
        turn: runningTurn(),
      }), null)).rejects.toThrow('forced initial failure')

      expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'unassigned-session')).toBe('unassigned_v1')
      expect(durableRows('unassigned-session')).toMatchObject({
        state: undefined,
        messages: [],
        turns: [],
        checkpoints: [],
        history: { revision: 0, nextSequence: 1 },
        entries: [],
      })
      await expect(storage.load('unassigned-session')).resolves.toBeNull()
    })

    it('skips an empty unassigned session in Core lists and fails closed if it is polluted', async () => {
      createOwnedSession('unassigned-session', 'unassigned_v1')
      const storage = createStorage()

      await expect(storage.list()).resolves.toEqual([])
      getDb().prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('unassigned-session')

      await expect(storage.list()).rejects.toThrow('harness_session_unassigned_transcript_not_empty')
    })
  })

  describe('save cadence, CAS, and snapshot contract validation', () => {
    it('appends one settled owner snapshot for multiple tool results saved together', async () => {
      const id = 'grouped-results'
      createOwnedSession(id)
      const calls = ['c1', 'c2', 'c3'].map(callId => ({ id: callId, name: 'lookup', arguments: {}, argumentsJson: '{}' }))
      const messages = [
        textMessage('user-1', 'user', 'ask', 10),
        textMessage('owner', 'assistant', '', 11, { toolCalls: calls }),
        ...calls.map((call, index) => textMessage(call.id, 'tool', call.id, 12 + index, {
          toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false },
        })),
      ]
      await createStorage().save(snapshot({
        sessionId: id,
        revision: 0,
        updatedAt: 20,
        messages,
        turn: runningTurn(messages.slice(1).map(message => message.id)),
      }), null)
      expect(getDb().prepare("SELECT count(*) FROM session_history_entries WHERE message_id='owner'").pluck().get()).toBe(2)
      expect((await createStorage().load(id))?.messages).toEqual(messages)
    })

    it('updates the active turn while retaining completed turns, outputs and checkpoints in place', async () => {
      const id = 'incremental-turn-save'
      createOwnedSession(id)
      const storage = createStorage()
      const before = snapshot({
        sessionId: id,
        revision: 0,
        updatedAt: 12,
        messages: [
          textMessage('user-1', 'user', 'First', 10),
          textMessage('assistant-1', 'assistant', 'Retained', 11),
          textMessage('user-2', 'user', 'Next', 12),
        ],
        turns: [
          { ...runningTurn(['assistant-1']), status: 'completed', completedAt: 11 },
          { id: 'turn-2', status: 'running', startedAt: 12, inputMessageId: 'user-2', outputMessageIds: [] },
        ],
        checkpoints: [{
          id: 'checkpoint-1',
          createdAt: 11,
          sourceMessageCount: 2,
          sourceMessageIds: ['user-1', 'assistant-1'],
          summary: [{ type: 'text', text: 'Retained checkpoint' }],
          estimatedTokensBefore: 20,
          estimatedTokensAfter: 5,
        }],
      })
      await storage.save(before, null)
      const retained = durableRows(id)
      getDb().exec(`
        CREATE TRIGGER keep_completed_turn BEFORE UPDATE ON ${HBS_HARNESS_CORE_TURNS_TABLE}
        WHEN OLD.status = 'completed' BEGIN SELECT RAISE(ABORT, 'completed turn rewritten'); END;
        CREATE TRIGGER keep_turns BEFORE DELETE ON ${HBS_HARNESS_CORE_TURNS_TABLE}
        BEGIN SELECT RAISE(ABORT, 'turn deleted'); END;
        CREATE TRIGGER keep_checkpoints BEFORE DELETE ON ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
        BEGIN SELECT RAISE(ABORT, 'checkpoint deleted'); END;
      `)
      const next = {
        ...before,
        revision: 1,
        updatedAt: 13,
        turns: [before.turns[0]!, { ...before.turns[1]!, pendingAssistant: textMessage('pending-2', 'assistant', 'Working', 13) }],
      }
      await storage.save(next, 0)
      const after = durableRows(id)
      expect(after.turns[0]).toEqual(retained.turns[0])
      expect(after.checkpoints).toEqual(retained.checkpoints)
      expect(after.messages).toEqual(retained.messages)
      expect(after.entries).toEqual(retained.entries)
      expect(await storage.load(id)).toEqual(next)
    })

    it('round-trips the complete Core save cadence without a shadow snapshot', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'Where should I go?', 10, { metadata: { source: 'hospital-demo' } })
      const started = snapshot({ revision: 0, messages: [user], turn: runningTurn() })

      await storage.save(started, null)
      await expect(storage.load('core-session')).resolves.toEqual(started)
      expect(getSessionHistoryRevision('core-session')).toBe(1)

      const checkpoint = {
        id: 'compaction-1',
        createdAt: 11,
        sourceMessageCount: 1,
        sourceMessageIds: ['user-1'],
        summary: [{ type: 'text' as const, text: 'User needs directions.' }],
        estimatedTokensBefore: 100,
        estimatedTokensAfter: 20,
        metadata: { reason: 'budget' },
      }
      await storage.save(snapshot({ revision: 1, messages: [user], turn: runningTurn(), checkpoints: [checkpoint] }), 0)
      expect(getSessionHistoryRevision('core-session')).toBe(1)

      const toolCall = textMessage('assistant-call', 'assistant', '', 12, {
        toolCalls: [{ id: 'call-1', name: 'lookup_location', arguments: { place: 'radiology' }, argumentsJson: '{"place":"radiology"}' }],
      })
      await storage.save(snapshot({ revision: 2, messages: [user, toolCall], turn: runningTurn(['assistant-call']), checkpoints: [checkpoint] }), 1)

      const toolResult = textMessage('tool-result', 'tool', 'Second floor.', 13, {
        content: [
          { type: 'text', text: 'Second floor.' },
          { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQIDBA==' }, name: 'route-preview.png' },
        ],
        toolResult: { callId: 'call-1', toolName: 'lookup_location', status: 'completed', isError: false },
      })
      await storage.save(snapshot({
        revision: 3,
        messages: [user, toolCall, toolResult],
        turn: runningTurn(['assistant-call', 'tool-result']),
        checkpoints: [checkpoint],
      }), 2)

      const answer = textMessage('assistant-answer', 'assistant', 'Go to the second floor.', 14)
      await storage.save(snapshot({
        revision: 4,
        messages: [user, toolCall, toolResult, answer],
        turn: runningTurn(['assistant-call', 'tool-result', 'assistant-answer']),
        checkpoints: [checkpoint],
      }), 3)

      const completed = snapshot({
        revision: 5,
        messages: [user, toolCall, toolResult, answer],
        turn: { ...runningTurn(['assistant-call', 'tool-result', 'assistant-answer']), status: 'completed', completedAt: 15 },
        checkpoints: [checkpoint],
      })
      await storage.save(completed, 4)

      await expect(storage.load('core-session')).resolves.toEqual(completed)
      expect(getSessionHistoryRevision('core-session')).toBe(4)
      const projectedMessages = getMessages('core-session')
      expect(projectedMessages.map((message) => message.id)).toEqual(['user-1', 'assistant-call', 'tool-result', 'assistant-answer'])
      expect(projectedMessages.find((message) => message.id === 'tool-result')?.role).toBe('tool')
      expect(JSON.parse(projectedMessages.find((message) => message.id === 'assistant-call')?.toolCalls ?? '[]'))
        .toEqual([expect.objectContaining({ id: 'call-1', status: 'completed', result: 'Second floor.' })])
      expect(JSON.parse(projectedMessages.find((message) => message.id === 'assistant-call')?.attachments ?? '[]')).toEqual([{
        type: 'image',
        name: 'route-preview.png',
        mimeType: 'image/png',
        content: 'AQIDBA==',
      }])
      const durable = durableRows('core-session')
      expect(durable.session).toMatchObject({ messageCount: 3 })
      expect(durable.entries).toHaveLength(5)
      expect(durable.checkpoints).toHaveLength(1)
      expect(JSON.stringify(durable)).not.toContain('snapshot_json')
    })

    it('rolls back messages, lineage and state together on a late relational failure', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'hello', 10)
      await storage.save(snapshot({ revision: 0, messages: [user], turn: runningTurn() }), null)
      const before = durableRows('core-session')

      getDb().exec(`
        CREATE TRIGGER reject_harness_turn_rewrite
        BEFORE INSERT ON ${HBS_HARNESS_CORE_TURNS_TABLE}
        BEGIN SELECT RAISE(ABORT, 'forced late failure'); END;
      `)
      const answer = textMessage('assistant-1', 'assistant', 'world', 11)
      const next = snapshot({ revision: 1, messages: [user, answer], turn: runningTurn(['assistant-1']) })

      await expect(storage.save(next, 0)).rejects.toThrow('forced late failure')
      expect(durableRows('core-session')).toEqual(before)
    })

    it('rejects stale CAS before any second writer can change durable rows', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'hello', 10)
      await storage.save(snapshot({ revision: 0, messages: [user], turn: runningTurn() }), null)
      const firstAnswer = textMessage('assistant-first', 'assistant', 'first', 11)
      await storage.save(snapshot({ revision: 1, messages: [user, firstAnswer], turn: runningTurn(['assistant-first']) }), 0)
      const before = durableRows('core-session')
      const competingAnswer = textMessage('assistant-other', 'assistant', 'other', 11)

      await expect(storage.save(snapshot({
        revision: 1,
        messages: [user, competingAnswer],
        turn: runningTurn(['assistant-other']),
      }), 0)).rejects.toBeInstanceOf(HarnessStorageConflictError)
      expect(durableRows('core-session')).toEqual(before)
    })

    it('rejects sparse arrays recursively before changing durable state', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      await expect(storage.load('core-session')).resolves.toBeNull()
      const user = textMessage('user-1', 'user', 'hello', 10)
      const candidates: readonly HarnessSessionSnapshot[] = [
        snapshot({ revision: 0, messages: new Array<HarnessMessage>(1) }),
        snapshot({ revision: 0, messages: [{ ...user, content: new Array<HarnessMessage['content'][number]>(1) }], turn: runningTurn() }),
        snapshot({ revision: 0, messages: [user], turn: runningTurn(new Array<string>(1)) }),
        snapshot({ revision: 0, messages: [user], turn: runningTurn(), checkpoints: new Array<HarnessSessionSnapshot['contextCheckpoints'][number]>(1) }),
        snapshot({ revision: 0, messages: [{ ...user, metadata: { nested: new Array<never>(1) } }], turn: runningTurn() }),
      ]

      for (const candidate of candidates) {
        await expect(storage.save(candidate, null)).rejects.toThrow('must contain only dense arrays')
      }
      await expect(storage.load('core-session')).resolves.toBeNull()
      expect(getMessages('core-session')).toEqual([])
      expect(getSessionHistoryRevision('core-session')).toBe(0)
    })

    it('rejects HBS product fields outside the exact Core snapshot contract', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const forged = {
        ...snapshot({ revision: 0, messages: [] }),
        productRoute: 'hbs',
      } as unknown as HarnessSessionSnapshot

      await expect(storage.save(forged, null)).rejects.toThrow('snapshot has an invalid shape')
      await expect(storage.load('core-session')).resolves.toBeNull()
      expect(getMessages('core-session')).toEqual([])
    })

    it('rejects message timestamps that canonical lineage would normalize', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()

      for (const createdAt of [-1, 10.5]) {
        await expect(storage.save(snapshot({
          revision: 0,
          messages: [textMessage('user-1', 'user', 'hello', createdAt)],
          turn: runningTurn(),
        }), null)).rejects.toThrow('snapshot.messages[0].createdAt must be a safe integer greater than or equal to 0')
      }

      await expect(storage.load('core-session')).resolves.toBeNull()
      expect(getMessages('core-session')).toEqual([])
      expect(getSessionHistoryRevision('core-session')).toBe(0)
    })

    it('rejects in-place changes to already committed caller-owned history on a draft save', async () => {
      const id = 'mutable-draft-prefix'
      createOwnedSession(id)
      const storage = createStorage()
      const part = { type: 'text' as const, text: 'Committed' }
      const initial = snapshot({
        sessionId: id,
        revision: 0,
        messages: [textMessage('user-1', 'user', '', 10, { content: [part] })],
        turn: runningTurn(),
      })
      await storage.save(initial, null)
      part.text = 'Rewritten'
      await expect(storage.save({ ...initial, revision: 1 }, 0)).rejects.toThrow('append-only')
      await closeDatabase()
      const recovered = await createStorage().load(id)
      expect(recovered?.revision).toBe(0)
      expect(recovered?.messages[0]?.content[0]).toEqual({ type: 'text', text: 'Committed' })
    })

    it('canonicalizes negative zero before append-only transition checks', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'hello', 10)
      const toolCall = textMessage('assistant-call', 'assistant', '', 11, {
        toolCalls: [{ id: 'call-negative-zero', name: 'measure_offset', arguments: { offset: -0 }, argumentsJson: '{"offset":-0}' }],
      })
      await storage.save(snapshot({ revision: 0, messages: [user, toolCall], turn: runningTurn(['assistant-call']) }), null)

      const toolResult = textMessage('tool-result', 'tool', 'zero', 12, {
        toolResult: { callId: 'call-negative-zero', toolName: 'measure_offset', status: 'completed', isError: false },
      })
      await expect(storage.save(snapshot({
        revision: 1,
        messages: [user, toolCall, toolResult],
        turn: runningTurn(['assistant-call', 'tool-result']),
      }), 0)).resolves.toBeUndefined()

      const loaded = await storage.load('core-session')
      expect(Object.is(loaded?.messages[1]?.toolCalls?.[0]?.arguments?.offset, -0)).toBe(false)
    })

    it('allows only a running turn to own an unsettled tail tool batch', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      const user = textMessage('user-1', 'user', 'hello', 10)
      const toolCall = textMessage('assistant-call', 'assistant', '', 11, {
        toolCalls: [{ id: 'call-1', name: 'lookup_location', arguments: {}, argumentsJson: '{}' }],
      })

      await expect(storage.save(snapshot({
        revision: 0,
        messages: [user, toolCall],
        turn: { ...runningTurn(['assistant-call']), status: 'failed', completedAt: 12, error: { message: 'stopped' } },
      }), null)).rejects.toThrow('unsettled tool call batch only on a running turn')
      await expect(storage.load('core-session')).resolves.toBeNull()

      const partialResult = textMessage('tool-result-a', 'tool', 'partial', 12, {
        toolResult: { callId: 'call-1', toolName: 'lookup_location', status: 'completed', isError: false },
      })
      const twoCalls = {
        ...toolCall,
        toolCalls: [...toolCall.toolCalls!, { id: 'call-2', name: 'lookup_location', arguments: {}, argumentsJson: '{}' }],
      }
      await expect(storage.save(snapshot({
        revision: 0,
        messages: [user, twoCalls, partialResult],
        turn: runningTurn(['assistant-call']),
      }), null)).rejects.toThrow('tool batch does not match its owning turn output sequence')
      await expect(storage.load('core-session')).resolves.toBeNull()

      await expect(storage.save(snapshot({
        revision: 0,
        messages: [user, toolCall],
        turn: runningTurn(['assistant-call']),
      }), null)).resolves.toBeUndefined()
      await expect(storage.load('core-session')).resolves.toMatchObject({
        turns: [{ status: 'running' }],
        messages: [{ role: 'user' }, { role: 'assistant', toolCalls: [{ id: 'call-1' }] }],
      })
    })
  })

  describe('listing, running discovery, deletion, and live Core turns', () => {
    it('lists only initialized Core sessions in Core creation order', async () => {
      const storage = createStorage()
      createOwnedSession('later')
      createOwnedSession('earlier')
      createOwnedSession('uninitialized-core')
      createOwnedSession('legacy-session', 'legacy')
      await storage.save(snapshot({ sessionId: 'later', revision: 0, messages: [], createdAt: 20, updatedAt: 20 }), null)
      await storage.save(snapshot({ sessionId: 'earlier', revision: 0, messages: [], createdAt: 10, updatedAt: 10 }), null)

      await expect(storage.list()).resolves.toEqual([
        expect.objectContaining({ id: 'earlier' }),
        expect.objectContaining({ id: 'later' }),
      ])
    })

    it('projects running session ids without decoding settled session payloads', async () => {
      const storage = createStorage()
      createOwnedSession('settled')
      createOwnedSession('running-later')
      createOwnedSession('running-earlier')
      await storage.save(snapshot({ sessionId: 'settled', revision: 0, messages: [], createdAt: 5, updatedAt: 5 }), null)
      for (const [sessionId, createdAt] of [['running-later', 20], ['running-earlier', 10]] as const) {
        const user = textMessage('user-1', 'user', sessionId, createdAt)
        await storage.save(snapshot({ sessionId, revision: 0, messages: [user], turn: runningTurn(), createdAt, updatedAt: createdAt }), null)
      }

      getDb().prepare(`UPDATE ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} SET metadata_json = '{invalid' WHERE session_id = 'settled'`).run()

      await expect(storage.listRunningSessionIds()).resolves.toEqual(['running-earlier', 'running-later'])
      await expect(storage.list()).rejects.toThrow()
    })

    it('fails product deletion closed after validating the Core revision', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      await storage.save(snapshot({ revision: 0, messages: [] }), null)

      await expect(storage.delete('core-session', 1)).rejects.toBeInstanceOf(HarnessStorageConflictError)
      await expect(storage.delete('core-session', 0)).rejects.toThrow('hbs_harness_core_product_delete_unavailable')
      expect(getSessionById('core-session')).not.toBeNull()
      await expect(storage.load('core-session')).resolves.not.toBeNull()
    })

    it('runs a real model-only Harness Core turn against the durable adapter', async () => {
      createOwnedSession('runtime-session')
      const storage = createStorage()
      const runtime = createHarnessCore({
        storage,
        model: {
          async *stream() {
            yield { type: 'text_delta' as const, delta: 'durable answer' }
            yield { type: 'done' as const, finishReason: 'stop' }
          },
        },
        tools: [],
      })
      const eventTypes: string[] = []
      for await (const event of runtime.runTurn({
        sessionId: 'runtime-session',
        message: [{ type: 'text', text: 'hello' }],
        modelId: 'model-1',
      })) {
        eventTypes.push(event.type)
      }

      expect(eventTypes).toContain('turn_started')
      expect(eventTypes.at(-1)).toBe('turn_completed')
      await expect(storage.load('runtime-session')).resolves.toMatchObject({
        revision: expect.any(Number),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'durable answer' }] },
        ],
        turns: [{ status: 'completed' }],
      })
      expect(getSessionHistoryRevision('runtime-session')).toBe(2)
    })

    it('commits tool intent before side effects and supports call-id reuse on a later turn', async () => {
      createOwnedSession('tool-runtime-session')
      const storage = createStorage()
      let modelTurn = 0
      const sideEffectObservations: Array<Readonly<{ status: string | undefined; roles: readonly string[] }>> = []
      const runtime = createHarnessCore({
        storage,
        model: {
          async *stream() {
            modelTurn += 1
            if (modelTurn % 2 === 1) {
              yield {
                type: 'tool_call' as const,
                call: { id: 'runtime-call-1', name: 'lookup_location', arguments: { place: 'radiology' }, argumentsJson: '{"place":"radiology"}' },
              }
              yield { type: 'done' as const, finishReason: 'tool_calls' }
              return
            }
            yield { type: 'text_delta' as const, delta: modelTurn === 2 ? 'Take the east lift.' : 'The route is unchanged.' }
            yield { type: 'done' as const, finishReason: 'stop' }
          },
        },
        tools: [{
          name: 'lookup_location',
          inputSchema: { type: 'object', properties: { place: { type: 'string' } }, required: ['place'], additionalProperties: false },
          async execute() {
            const rows = getMessages('tool-runtime-session')
            const callRow = rows.find((message) => message.role === 'assistant')
            const projectedCalls = JSON.parse(callRow?.toolCalls ?? '[]') as Array<{ status?: string }>
            sideEffectObservations.push(Object.freeze({
              status: projectedCalls[0]?.status,
              roles: Object.freeze(rows.map((message) => message.role)),
            }))
            return { status: 'completed' as const, content: [{ type: 'text' as const, text: 'Radiology is on level two.' }] }
          },
        }],
      })

      for await (const _event of runtime.runTurn({
        sessionId: 'tool-runtime-session',
        message: [{ type: 'text', text: 'Find radiology.' }],
        modelId: 'model-1',
      })) { /* consume */ }

      expect(sideEffectObservations).toEqual([{ status: 'pending', roles: ['user', 'assistant'] }])
      const reloaded = await storage.load('tool-runtime-session')
      expect(reloaded).toMatchObject({
        revision: expect.any(Number),
        turns: [{ status: 'completed' }],
        messages: [
          { role: 'user' },
          { role: 'assistant', toolCalls: [{ id: 'runtime-call-1' }] },
          { role: 'tool', toolResult: { callId: 'runtime-call-1', status: 'completed' } },
          { role: 'assistant', content: [{ type: 'text', text: 'Take the east lift.' }] },
        ],
      })
      const projectedRows = getMessages('tool-runtime-session')
      expect(JSON.parse(projectedRows.find((message) => message.toolCalls)?.toolCalls ?? '[]'))
        .toEqual([expect.objectContaining({ id: 'runtime-call-1', status: 'completed', result: 'Radiology is on level two.' })])

      for await (const _event of runtime.runTurn({
        sessionId: 'tool-runtime-session',
        message: [{ type: 'text', text: 'Check that route again.' }],
        modelId: 'model-1',
      })) { /* consume */ }

      expect(sideEffectObservations).toHaveLength(2)
      await expect(storage.load('tool-runtime-session')).resolves.toMatchObject({
        revision: expect.any(Number),
        turns: [{ status: 'completed' }, { status: 'completed' }],
      })
      const reusedCallRows = getMessages('tool-runtime-session')
        .filter((message) => message.toolCalls)
        .map((message) => JSON.parse(message.toolCalls ?? '[]')[0])
      expect(reusedCallRows).toEqual([
        expect.objectContaining({ id: 'runtime-call-1', status: 'completed' }),
        expect.objectContaining({ id: 'runtime-call-1', status: 'completed' }),
      ])
    })
  })
})

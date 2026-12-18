// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  createHarnessCore,
  createHarnessSessionBranchSnapshot,
  decodeHarnessSessionSnapshot,
  HarnessStorageConflictError,
  planHarnessSessionRegenerate,
  serializeJson,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessProviderContinuation,
  type HarnessSessionSnapshot,
  type JsonValue,
} from '@hongbaoshu/harness-core'

import {
  getMainSessionRuntimeAuthorityGeneration,
  revokeMainSessionRuntimeAuthority,
} from '../session-runtime-authority-lifecycle'
import {
  closeDatabase,
  ensureSessionExists,
  getDb,
  getMessages,
  getSessionById,
  resolveDatabasePath,
} from './app-database'
import { projectHarnessCoreTranscriptForRenderer } from './harness-core-message-renderer-projection'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'
import { createHbsHarnessStorage } from './hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE } from './hbs-harness-storage-schema'
import * as plainTranscript from './plain-transcript-read'
import * as sessionHistoryLineage from './session-history-lineage'
import {
  createOwnedSession,
  createStorage,
  durableRows,
  readSessionLedgerV0Sql,
  runningTurn,
  seedToolImageHistory,
  setupHarnessStorageTestLifecycle,
  snapshot,
  textMessage,
  withSessionOperationLease,
} from './test-support/harness-storage-harness'

describe('HbsHarnessStorage durability, snapshot cache, and reopen recovery', () => {
  setupHarnessStorageTestLifecycle(storageRoot)

  describe('WAL migration and durability', () => {
    it('backs up committed WAL data once, upgrades a frozen ledger and resumes its tools, images and checkpoints', async () => {
      const filename = resolveDatabasePath()
      const previous = new Database(filename)
      const root = path.join(path.dirname(filename), 'backups')
      try {
        previous.pragma('journal_mode = WAL')
        previous.pragma('wal_autocheckpoint = 0')
        previous.exec(readSessionLedgerV0Sql())
        expect(fs.statSync(filename + '-wal').size).toBeGreaterThan(0)
        getDb()
      } finally {
        previous.close()
      }
      const copies = fs.readdirSync(root)
      expect(copies).toHaveLength(1)
      const saved = new Database(path.join(root, copies[0]!, 'workbench.db'), { readonly: true })
      try {
        expect(saved.prepare('SELECT storage FROM workbench_format').pluck().get()).toBe('session-ledger')
        expect(saved.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(6)
        expect(saved.pragma('integrity_check', { simple: true })).toBe('ok')
      } finally {
        saved.close()
      }
      const id = 'release-fixture'
      const storage = createStorage()
      const original = await storage.load(id)
      expect(original?.messages.map(m => m.id)).toEqual(['u1', 'a1', 'u2', 'call', 'result', 'final'])
      expect(original?.messages[4]?.content).toMatchObject([
        { type: 'text', text: 'stored result '.repeat(24) },
        { type: 'image', source: { mediaType: 'image/png' } },
      ])
      expect(original?.contextCheckpoints[0]?.id).toBe('cp')
      expect(getSessionById(id)?.metadata?.futureField).toEqual({ sample: true })
      await storage.save({ ...original!, revision: 1, updatedAt: 16 }, 0)
      const branch = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: id,
        targetSession: { id: 'release-fork', title: 'fork', createdAt: 17, updatedAt: 17 },
      })
      await closeDatabase()
      expect((await createStorage().loadForTurn(id))?.revision).toBe(1)
      expect((await createStorage().load(branch.sessionId))?.messages).toEqual(original?.messages)
      expect(fs.readdirSync(root)).toEqual(copies)
    })

    it('preserves the unversioned ledger if the migration backup directory cannot be created', () => {
      const filename = resolveDatabasePath()
      const previous = new Database(filename)
      try {
        previous.exec(readSessionLedgerV0Sql())
        fs.writeFileSync(path.join(path.dirname(filename), 'backups'), 'unrelated file')
        expect(() => getDb()).toThrow()
        expect(previous.pragma('journal_mode', { simple: true })).toBe('delete')
        expect(previous.prepare('SELECT storage FROM workbench_format').pluck().get()).toBe('session-ledger')
        expect(previous.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(6)
      } finally {
        previous.close()
      }
    })

    it('keeps an acknowledged turn durable when the post-commit checkpoint signal fails', async () => {
      const sessionId = 'checkpoint-signal-failure'
      createOwnedSession(sessionId)
      const db = getDb()
      db.exec('CREATE TABLE wal_fixture(value BLOB); INSERT INTO wal_fixture VALUES (zeroblob(8388608))')
      const seed = snapshot({
        sessionId,
        revision: 0,
        turn: runningTurn(),
        messages: [textMessage('user-1', 'user', 'Preserve the committed message', 10)],
      })
      const post = Worker.prototype.postMessage
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const signal = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message, ...rest) {
        if (message === 'checkpoint') throw new Error('unavailable checkpoint mailbox')
        return post.call(this, message, ...rest)
      })
      try {
        await expect(createStorage().save(seed, null)).resolves.toBeUndefined()
        expect(signal).toHaveBeenCalledWith('checkpoint')
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('WAL pressure'), expect.any(Error))
      } finally {
        signal.mockRestore()
        warn.mockRestore()
      }
      await closeDatabase()
      expect(await createStorage().load(sessionId)).toEqual(seed)
      expect(getDb().pragma('foreign_key_check')).toEqual([])
    })
  })

  describe('confirmed snapshot cache and multi-reader coherence', () => {
    it('reuses the committed retry witness with a compression checkpoint and rejects it after a projection write', async () => {
      const id = 'sealed-retry'
      const { seed } = seedToolImageHistory(id)
      const turns = [...seed.turns]
      turns[1] = {
        ...turns[1]!,
        samplingCheckpoint: {
          requestId: 'retry',
          messageIds: seed.messages.slice(0, -1).map(message => message.id),
          contextCheckpointIds: ['cp'],
          modelTurn: 1,
          attempt: 1,
        },
        outcome: { status: 'incomplete', reason: 'overloaded', retryable: true },
      }
      const writer = createStorage()
      await writer.save({ ...seed, turns }, null)
      const db = getDb()
      const reads = vi.spyOn(db, 'prepare')
      try {
        expect(await createStorage().loadForTurn(id)).toBe(await writer.loadForTurn(id))
        expect(reads.mock.calls.some(([query]) => query.includes('prefix_json AS prefixJson'))).toBe(false)
        db.prepare("UPDATE messages SET metadata='{}' WHERE session_id=? AND id='u1'").run(id)
        await expect(createStorage().loadForTurn(id)).rejects.toThrow()
      } finally {
        reads.mockRestore()
      }
    })

    it('reuses adjacent authorized turn views, reloads after an external write, and rejects revoked readers', async () => {
      const sessionId = 'adjacent-runtime'
      createOwnedSession(sessionId)
      const options = {
        resolveDatabase: getDb,
        runtimeAuthority: { sessionId, generation: getMainSessionRuntimeAuthorityGeneration(sessionId) },
      }
      const first = createHbsHarnessStorage(options)
      const seeded = snapshot({ sessionId, revision: 0, messages: [textMessage('u', 'user', 'question', 10)] })
      await first.save(seeded, null)
      const before = await first.loadForTurn!(sessionId)
      const second = createHbsHarnessStorage(options)
      expect(await second.loadForTurn!(sessionId)).toBe(before)
      const db = getDb()
      db.prepare(`UPDATE sessions SET updated_at = updated_at + 1, message_count = message_count,
        metadata = json_set(metadata, '$.lastExecutionModelLabel','changed', '$.workbenchObjectState', '{}') WHERE id = ?`).run(sessionId)
      expect(await second.loadForTurn!(sessionId)).toBe(before)
      db.prepare('UPDATE hbs_harness_core_session_state SET revision = revision + 1 WHERE session_id = ?').run(sessionId)
      const updated = await second.loadForTurn!(sessionId)
      expect(updated?.revision).toBe(1)
      const external = new Database(getDb().name)
      try { external.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('renamed', sessionId) }
      finally { external.close() }
      const refreshed = await second.loadForTurn!(sessionId)
      expect(refreshed).toEqual(updated)
      expect(refreshed).not.toBe(updated)
      db.prepare('UPDATE sessions SET message_count = message_count + 1 WHERE id = ?').run(sessionId)
      await expect(second.loadForTurn!(sessionId)).rejects.toThrow()
      revokeMainSessionRuntimeAuthority(sessionId, 'context_reset')
      await expect(second.loadForTurn!(sessionId)).rejects.toThrow('authority_revoked')
    })

    it.each(['same connection', 'other connection'] as const)('does not hide changed durable bytes behind a cached snapshot (%s)', async (connection) => {
      const id = 'changed-cached-storage'
      createOwnedSession(id)
      const storage = createStorage()
      const first = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'Retained', 10)], turn: runningTurn() })
      await storage.save(first, null)
      const database = connection === 'same connection' ? getDb() : new Database(getDb().name)
      await storage.load(id)
      await storage.load(id)
      try { database.prepare('UPDATE messages SET metadata = ? WHERE session_id = ?').run('{unreadable', id) }
      finally { if (database !== getDb()) database.close() }
      await expect(storage.load(id)).rejects.toThrow()
      await expect(storage.save({ ...first, revision: 1, updatedAt: 11 }, 0)).rejects.toThrow()
      expect((getDb().prepare('SELECT metadata FROM messages WHERE session_id = ?').get(id) as { metadata: string }).metadata).toBe('{unreadable')
      expect((getDb().prepare(`SELECT revision FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?`).get(id) as { revision: number }).revision).toBe(0)
    })

    it('reuses committed reads across Host readers and never publishes a rolled-back read', async () => {
      const id = 'verified-read-rollback'
      createOwnedSession(id)
      const storage = createStorage()
      const first = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'retained', 10)], turn: runningTurn() })
      await storage.save(first, null)
      const verified = await storage.load(id)
      expect(await createStorage().load(id)).toBe(verified)
      let provisional: Promise<HarnessSessionSnapshot | null> | undefined
      expect(() => getDb().transaction(() => {
        getDb().prepare(`UPDATE ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} SET model_id=? WHERE session_id=?`).run('provisional', id)
        provisional = createStorage().load(id)
        throw new Error('outer rollback')
      })()).toThrow('outer rollback')
      expect((await provisional)?.modelId).toBe('provisional')
      expect(await createStorage().load(id)).toEqual(first)
    })

    it('keeps a failed save and an outer transaction rollback out of the confirmed snapshot cache', async () => {
      const id = 'cached-save-rollback'
      createOwnedSession(id)
      const storage = createStorage()
      const first = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'Retained', 10)], turn: runningTurn() })
      await storage.save(first, null)
      const next = { ...first, revision: 1, updatedAt: 11, turns: [{ ...first.turns[0]!, pendingAssistant: textMessage('pending', 'assistant', 'Recoverable', 11) }] }
      let nested: Promise<void> | undefined
      expect(() => getDb().transaction(() => { nested = storage.save(next, 0); throw new Error('outer rollback') })()).toThrow('outer rollback')
      await nested
      expect(durableRows(id).state).toMatchObject({ revision: 0 })
      getDb().exec(`CREATE TRIGGER reject_save BEFORE UPDATE ON ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
        WHEN NEW.session_id = '${id}' AND NEW.revision = 1 BEGIN SELECT RAISE(ABORT, 'write failed'); END;`)
      await expect(storage.save(next, 0)).rejects.toThrow('write failed')
      expect(durableRows(id).state).toMatchObject({ revision: 0 })
      getDb().exec('DROP TRIGGER reject_save')
      await storage.save(next, 0)
      await closeDatabase()
      expect(await storage.load(id)).toEqual(next)
    })

    it('reuses the confirmed snapshot across unrelated database writes and skips rewriting unchanged system_prompt', async () => {
      const id = 'cached-save-unrelated-writes'
      createOwnedSession(id)
      const storage = createStorage()
      const first = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'Retained', 10)], turn: runningTurn() })
      await storage.save(first, null)
      const db = getDb()
      db.prepare('INSERT INTO hbs_tool_prefix_request_bindings (session_id, declaration_request_id, source_request_id) VALUES (?, ?, ?)')
        .run(id, 'declaration-probe', 'source-probe')
      const siblingId = 'cached-save-sibling-session'
      createOwnedSession(siblingId)
      await createStorage().save(snapshot({
        sessionId: siblingId,
        revision: 0,
        messages: [textMessage('sibling-user', 'user', 'Sibling work', 10)],
        turn: { ...runningTurn(), inputMessageId: 'sibling-user' },
      }), null)
      db.exec(`
        CREATE TEMP TRIGGER forbid_unchanged_system_prompt_rewrite
        BEFORE UPDATE OF system_prompt ON main.${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
        WHEN NEW.session_id = '${id}' AND NEW.revision = 1
        BEGIN SELECT RAISE(ABORT, 'unchanged system_prompt rewritten'); END;
      `)
      const prepareSpy = vi.spyOn(db, 'prepare')
      const second = {
        ...first,
        revision: 1,
        updatedAt: 11,
        messages: [...first.messages, textMessage('assistant-1', 'assistant', 'Done', 11)],
        turns: [{ ...first.turns[0]!, outputMessageIds: ['assistant-1'] }],
      }
      try {
        await storage.save(second, 0)
        const preparedSql = prepareSpy.mock.calls.map(([sql]) => String(sql))
        expect(preparedSql.some((sql) => sql.includes('ORDER BY history_sequence ASC, rowid ASC'))).toBe(false)
      } finally {
        prepareSpy.mockRestore()
      }
      const third = { ...second, revision: 2, updatedAt: 12, systemPrompt: 'Updated prompt.' }
      await storage.save(third, 1)
      await closeDatabase()
      expect(await storage.load(id)).toEqual(third)
    })

    it('honors another writer and rejects mutable caller history after a cached save', async () => {
      const id = 'cached-save-cas'
      createOwnedSession(id)
      const storage = createStorage()
      const first = snapshot({ sessionId: id, revision: 0, messages: [textMessage('user-1', 'user', 'Retained', 10)], turn: runningTurn() })
      await storage.save(first, null)
      const next = { ...first, revision: 1, updatedAt: 11 }
      await createStorage().save(next, 0)
      await expect(storage.save(next, 0)).rejects.toBeInstanceOf(HarnessStorageConflictError)
      await expect(storage.save({ ...first, revision: 2, updatedAt: 12, messages: [textMessage('user-1', 'user', 'Changed', 10)] }, 1)).rejects.toThrow('append-only')
      expect(await storage.load(id)).toEqual(next)
    })
  })

  describe('reopen recovery, compacted turns, deferred MCP results, and continuations', () => {
    it('recovers a structured final answer from SQLite in the original session and its fork', async () => {
      const sessionId = 'structured-child'
      createOwnedSession(sessionId)
      const storage = createStorage()
      const core = createHarnessCore({
        storage,
        model: {
          capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: true },
          async *stream() {
            yield { type: 'final_output', value: { count: 2 } }
            yield { type: 'done', finishReason: 'stop' }
          },
        },
      })
      const contract = {
        name: 'agent_task_output',
        toolMode: 'available' as const,
        jsonSchema: { type: 'object' as const, properties: { count: { type: 'integer' as const } }, required: ['count'] },
      }
      let terminal: string | undefined
      for await (const event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'Count the entries.' }], finalOutput: contract })) {
        terminal = event.type
      }
      expect(terminal).toBe('turn_completed')
      await closeDatabase()
      const now = Date.now()
      const child = createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: sessionId,
        targetSession: { id: 'structured-fork', title: 'Continue', createdAt: now, updatedAt: now },
      }).sessionId
      await closeDatabase()
      for (const id of [sessionId, child]) {
        const reloaded = await createStorage().load(id)
        expect(reloaded?.messages.at(-1)?.finalOutput).toEqual({ contract, value: { count: 2 }, canonicalJson: '{"count":2}' })
      }
    })

    it.each(['unrelated write', 'damaged prefix'] as const)('reopens a compacted mixed turn and rechecks a stale save (%s)', async (write) => {
      const id = 'compacted-turn-open'
      createOwnedSession(id)
      createOwnedSession('unrelated-session')
      const original = [
        textMessage('u1', 'user', 'old question', 10),
        textMessage('a1', 'assistant', '', 11, { toolCalls: [{ id: 'lookup-1', name: 'lookup', arguments: { key: 'old' }, argumentsJson: '{"key":"old"}' }] }),
        textMessage('r1', 'tool', 'Archived evidence. '.repeat(2000), 12, { toolResult: { callId: 'lookup-1', toolName: 'lookup', status: 'completed', isError: false } }),
        textMessage('a2', 'assistant', 'Old answer', 13, { reasoning: 'Archived reasoning' }),
        textMessage('u2', 'user', 'Retained question', 14),
        textMessage('a3', 'assistant', 'Retained answer', 15),
      ]
      const seed = snapshot({
        sessionId: id,
        revision: 0,
        updatedAt: 15,
        messages: original,
        turns: [
          { id: 'history-turn', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a2', outputMessageIds: ['a1', 'r1', 'a2'], startedAt: 10, completedAt: 13 },
          { id: 'recent-turn', status: 'completed', inputMessageId: 'u2', assistantMessageId: 'a3', outputMessageIds: ['a3'], startedAt: 14, completedAt: 15 },
        ],
        checkpoints: [{
          id: 'mixed-checkpoint',
          createdAt: 15,
          sourceMessageCount: 4,
          sourceMessageIds: original.slice(0, 4).map(message => message.id),
          summary: [{ type: 'text', text: 'Verified summary' }],
          estimatedTokensBefore: 500,
          estimatedTokensAfter: 20,
        }],
      })
      await createStorage().save(seed, null)
      await closeDatabase()
      ensureSessionExists({ id, title: 'Existing compacted chat' })
      const storage = createStorage()
      const fullLoad = vi.spyOn(storage, 'load')
      const fullRead = vi.spyOn(plainTranscript, 'readPlainTranscript')
      const archiveRead = vi.spyOn(sessionHistoryLineage, 'readSessionHistoryMessageAtPosition')
      const requests: HarnessModelRequest[] = []
      const runtime = createHarnessCore({
        storage,
        model: {
          async *stream(request) {
            requests.push(request)
            const writer = new Database(getDb().name)
            try {
              if (write === 'unrelated write') writer.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Updated', 'unrelated-session')
              else writer.prepare('UPDATE messages SET metadata = ? WHERE session_id = ? AND id = ?').run('{invalid', id, 'u1')
            } finally {
              writer.close()
            }
            yield { type: 'text_delta', delta: 'Current answer' }
            yield { type: 'done' }
          },
        },
      })
      const run = async () => {
        for await (const event of runtime.runTurn({ sessionId: id, message: [{ type: 'text', text: 'Current question' }], automaticTokenCompaction: false })) {
          if (event.type === 'turn_completed') return event.session
        }
      }
      let committed: HarnessSessionSnapshot | undefined
      try {
        if (write === 'damaged prefix') {
          await expect(run()).rejects.toThrow()
          expect(fullRead).toHaveBeenCalledWith(getDb(), id, expect.any(Function))
          expect(durableRows(id).turns.at(-1)).toMatchObject({ status: 'running' })
          return
        }
        committed = await run()
        expect(fullRead).not.toHaveBeenCalled()
        expect(archiveRead).not.toHaveBeenCalled()
      } finally {
        fullRead.mockRestore()
        archiveRead.mockRestore()
      }
      expect(fullLoad).not.toHaveBeenCalled()
      expect(committed?.messages).toHaveLength(8)
      expect(Object.getOwnPropertyDescriptor(committed!.messages[2]!, 'content')?.get).toBeTypeOf('function')
      expect(Object.getOwnPropertyDescriptor(committed!.messages[4]!, 'content')?.get).toBeUndefined()
      expect(requests).toHaveLength(1)
      const modelInput = JSON.stringify(requests[0]?.messages)
      expect(modelInput).toContain('Verified summary')
      expect(modelInput).toContain('Retained question')
      expect(modelInput).toContain('Current question')
      expect(modelInput).not.toContain('Archived evidence')
      const detached = decodeHarnessSessionSnapshot(committed)
      expect(detached.messages.slice(0, 6)).toEqual(original)
      await expect(createStorage().save({
        ...detached,
        revision: detached.revision + 1,
        messages: [textMessage('u1', 'user', 'Changed archived question', 10), ...detached.messages.slice(1)],
      }, detached.revision)).rejects.toThrow('Harness session messages are append-only.')
      await closeDatabase()
      expect((await createStorage().load(id))?.messages.slice(0, 6)).toEqual(original)
    })

    it('retains long clarification text across SQLite close and reopen and delivers it to the model again', async () => {
      const sessionId = 'long-clarification-reopen'
      createOwnedSession(sessionId)
      const text = '  开头\n' + '完整用户回答🌏\n'.repeat(6_000) + '\n结尾  '
      const resultText = JSON.stringify({ data: { projection: text } })
      const requests: HarnessModelRequest[] = []
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: resultText }] }))
      const model: HarnessModel = {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: { id: 'question-1', name: 'ask_user_question', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Received.' }
            yield { type: 'done' }
          }
        },
      }
      for (const turn of [1, 2]) {
        const runtime = createHarnessCore({
          model,
          storage: createStorage(),
          config: { toolLoop: { preserveToolResultTextFor: ['ask_user_question'] } },
          tools: [{ name: 'ask_user_question', inputSchema: { type: 'object', properties: {} }, execute }],
        })
        if (turn === 2) await runtime.recoverSession(sessionId)
        const events = []
        for await (const event of runtime.runTurn({
          sessionId,
          message: [{ type: 'text', text: 'Continue.' }],
          inputCapacityTokens: 950_000,
          automaticTokenCompaction: false,
        })) {
          events.push(event)
        }
        expect(events.at(-1)?.type).toBe('turn_completed')
        const retained = (await runtime.getSession(sessionId))?.messages.find(message => message.role === 'tool')
        expect(retained?.content[0]?.type === 'text' && retained.content[0].text === resultText).toBe(true)
        await closeDatabase()
      }
      expect(execute).toHaveBeenCalledTimes(1)
      expect(requests).toHaveLength(3)
      for (const request of requests.slice(1)) {
        const content = request.messages.find(message => message.role === 'tool')?.content[0]
        expect(content?.type === 'text' && content.text === resultText).toBe(true)
      }
    })

    it.each(['exact', 'truncated', 'failed', 'failed-turn', 'cancelled-turn'] as const)('keeps a %s active MCP result semantically exact across persistence', async mode => {
      const sessionId = `active-mcp-result-${mode}`
      createOwnedSession(sessionId)
      const storage = createStorage()
      const call = { id: 'mcp-call-1', name: 'mcp_fixture', arguments: {}, argumentsJson: '{}' }
      const content = [{ type: 'text' as const, text: 'durable MCP response\n'.repeat(4_000) }]
      const raw = JSON.stringify({ content })
      const execute = vi.fn(() => ({ status: mode === 'failed' ? 'failed' as const : 'completed' as const, content, metadata: { hbsMcpToolResultJson: raw } }))
      const controller = new AbortController()
      const expectedTerminal = mode === 'failed-turn' ? 'turn_failed' : mode === 'cancelled-turn' ? 'turn_cancelled' : 'turn_completed'
      const requests: HarnessModelRequest[] = []
      const runtime = createHarnessCore({
        storage,
        model: {
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              yield { type: 'tool_call', call }
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            if (mode === 'failed-turn') throw new Error('Fixture model failure.')
            if (mode === 'cancelled-turn') controller.abort(new Error('Fixture cancellation.'))
            yield { type: 'text_delta', delta: 'Read and retained.' }
            yield { type: 'done' }
          },
        },
        tools: [{ name: call.name, inputSchema: { type: 'object', properties: {} }, execute }],
        config: { toolLoop: { preserveToolResultTextFor: [call.name] } },
      })
      const originalRead = sessionHistoryLineage.readSessionHistoryMessageAtPosition
      const read = mode === 'truncated'
        ? vi.spyOn(sessionHistoryLineage, 'readSessionHistoryMessageAtPosition').mockImplementation((database, input) => {
            const row = originalRead(database, input)
            if (!row || row.role !== 'tool' || !row.metadata) return row
            const metadata = JSON.parse(row.metadata)
            metadata.harnessCoreMessageV1.content = [{ type: 'text', text: 'stored preview only' }]
            return { ...row, metadata: JSON.stringify(metadata) }
          })
        : undefined
      const defer = vi.spyOn(storage, 'deferPersistedToolResult')
      let terminal: HarnessSessionSnapshot | undefined
      try {
        for await (const event of runtime.runTurn({
          sessionId,
          message: [{ type: 'text', text: 'Use the MCP fixture.' }],
          inputCapacityTokens: 950_000,
          automaticTokenCompaction: false,
          signal: controller.signal,
        })) {
          if (event.type === 'tool_result') expect(event.result).toMatchObject({ content, metadata: { hbsMcpToolResultJson: raw } })
          if (event.type === 'turn_completed' || event.type === 'turn_failed' || event.type === 'turn_cancelled') {
            expect(event.type).toBe(expectedTerminal)
            terminal = event.session
          }
        }
      } finally {
        read?.mockRestore()
      }
      expect(terminal).toBeDefined()
      expect(defer).toHaveBeenCalledTimes(mode === 'failed' ? 0 : 1)
      if (mode !== 'failed') expect(defer.mock.results[0]!.value === defer.mock.calls[0]![0]).toBe(mode === 'truncated')
      if (mode === 'exact' || mode === 'failed-turn' || mode === 'cancelled-turn') {
        const internal = (defer.mock.results[0]!.value as HarnessSessionSnapshot).messages.find(message => message.role === 'tool')!
        expect(Object.getOwnPropertyDescriptor(internal, 'content')?.get).toBeTypeOf('function')
      }
      const executedResult = terminal!.messages.find(message => message.role === 'tool')!
      expect(Object.getOwnPropertyDescriptor(executedResult, 'content')?.value).toEqual(content)
      expect(execute).toHaveBeenCalledOnce()
      expect(requests[1]!.messages.find(message => message.role === 'tool')?.content).toEqual(content)
      await closeDatabase()
      expect(executedResult.content).toEqual(content)
      expect(JSON.parse(serializeJson(terminal as unknown as JsonValue)).messages.find((message: HarnessMessage) => message.role === 'tool').content).toEqual(content)
      const branch = createHarnessSessionBranchSnapshot({ snapshot: terminal!, targetSessionId: `${sessionId}-branch`, createdAt: Date.now() })
      expect(branch.messages.find(message => message.role === 'tool')?.content).toEqual(content)
      const restored = (await createStorage().load(sessionId))!.messages.find(message => message.role === 'tool')!
      expect(restored.content).toEqual(content)
      expect(restored.metadata?.hbsMcpToolResultJson).toBe(raw)
    })

    it('attests deferred active MCP digests across stamp invalidation and publishes owned active history on follow-up turns', async () => {
      const sessionId = 'active-mcp-result-follow-up'
      createOwnedSession(sessionId)
      const storage = createStorage()
      const call = { id: 'mcp-call-1', name: 'mcp_fixture', arguments: {}, argumentsJson: '{}' }
      const content = [{ type: 'text' as const, text: 'durable MCP response\n'.repeat(4_000) }]
      const raw = JSON.stringify({ content })
      let samples = 0
      const runtime = createHarnessCore({
        storage,
        compactor: { async compact() { return { summary: [{ type: 'text', text: 'Compacted earlier MCP exchange.' }] } } },
        model: {
          async *stream() {
            samples += 1
            if (samples === 1) {
              yield { type: 'tool_call', call }
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            getDb().prepare('UPDATE hbs_harness_core_session_state SET revision = revision WHERE session_id = ?').run(sessionId)
            yield { type: 'text_delta', delta: `Reply ${samples}.` }
            yield { type: 'done' }
          },
        },
        tools: [{
          name: call.name,
          inputSchema: { type: 'object', properties: {} },
          execute: () => ({ status: 'completed' as const, content, metadata: { hbsMcpToolResultJson: raw } }),
        }],
        config: { toolLoop: { preserveToolResultTextFor: [call.name] } },
      })

      for await (const event of runtime.runTurn({
        sessionId,
        message: [{ type: 'text', text: 'Run MCP tool.' }],
        inputCapacityTokens: 950_000,
        automaticTokenCompaction: false,
      })) {
        expect(event.type).not.toBe('turn_failed')
      }

      let secondTerminal: HarnessSessionSnapshot | undefined
      for await (const event of runtime.runTurn({
        sessionId,
        message: [{ type: 'text', text: 'Follow up on warm storage.' }],
        inputCapacityTokens: 950_000,
        automaticTokenCompaction: false,
      })) {
        expect(event.type).not.toBe('turn_failed')
        if (event.type === 'turn_completed') secondTerminal = event.session
      }
      expect(secondTerminal).toBeDefined()
      const secondTurnToolResult = secondTerminal!.messages.find(message => message.role === 'tool')!
      expect(Object.getOwnPropertyDescriptor(secondTurnToolResult, 'content')?.value).toEqual(content)

      let compactedTerminal: HarnessSessionSnapshot | undefined
      const readSpy = vi.spyOn(sessionHistoryLineage, 'readSessionHistoryMessageAtPosition')
      try {
        for await (const event of runtime.runTurn({
          sessionId,
          message: [{ type: 'text', text: 'Compact history and continue.' }],
          inputCapacityTokens: 200,
          automaticTokenCompaction: true,
        })) {
          expect(event.type).not.toBe('turn_failed')
          if (event.type === 'turn_completed') compactedTerminal = event.session
        }
        expect(compactedTerminal?.contextCheckpoints.length).toBeGreaterThan(0)
        expect(readSpy).not.toHaveBeenCalled()
      } finally {
        readSpy.mockRestore()
      }

      await closeDatabase()
      expect(secondTurnToolResult.content).toEqual(content)
    })

    it('reopens malformed tool arguments without changing their raw history or executing them', async () => {
      const sessionId = 'malformed-tool-reload'
      createOwnedSession(sessionId)
      const invalidCall = { id: 'invalid-read', name: 'read_file', arguments: null, argumentsJson: '{"path":' }
      const requests: HarnessModelRequest[] = []
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
      const model: HarnessModel = {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: invalidCall }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'The invalid call was not executed.' }
            yield { type: 'done' }
          }
        },
      }
      const tools = [{ name: 'read_file', inputSchema: { type: 'object' as const, properties: {} }, execute }]
      let runtime = createHarnessCore({ model, tools, storage: createStorage() })
      for await (const event of runtime.runTurn({ sessionId, message: [{ type: 'text', text: 'Inspect the file.' }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
      const stored = await runtime.getSession(sessionId)
      expect(stored?.messages[1]?.toolCalls).toEqual([invalidCall])
      expect(stored?.messages[2]).toMatchObject({ toolResult: { status: 'failed' }, metadata: { executed: false } })
      await closeDatabase()
      runtime = createHarnessCore({ model, tools, storage: createStorage() })
      expect(await runtime.getSession(sessionId)).toEqual(stored)
      for await (const event of runtime.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue after reopening.' }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
      expect(requests).toHaveLength(3)
      expect(requests[2].messages.find(message => message.toolCalls)?.toolCalls).toEqual([invalidCall])
      expect(execute).not.toHaveBeenCalled()
    })

    it('reopens a failed hosted sampling and retries its checkpoint while preserving settled Host effects and old evidence', async () => {
      createOwnedSession('hosted-retry')
      let storage = createStorage()
      const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'saved' }] }))
      const requests: HarnessModelRequest[] = []
      const failedContinuation: HarnessProviderContinuation = {
        schemaVersion: 1,
        provider: 'xai',
        protocol: 'openai-responses',
        data: { outputItems: [{ type: 'reasoning', encrypted_content: 'retained-native' }, { type: 'web_search_call', id: 'web', status: 'in_progress' }] },
      }
      const model: HarnessModel = {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: { id: 'save-1', name: 'save', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (requests.length === 2) {
            yield { type: 'text_delta', delta: '我来搜索。' }
            yield {
              type: 'provider_activity',
              activity: {
                id: 'web',
                nativeId: 'web',
                provider: 'xai',
                protocol: 'openai-responses',
                tool: 'web_search',
                status: 'running',
                declared: true,
                query: 'retry query',
              },
            }
            yield { type: 'provider_continuation', continuation: failedContinuation }
            yield {
              type: 'done',
              finishReason: 'stop',
              nextAction: 'incomplete',
              outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true },
            }
          } else {
            yield { type: 'text_delta', delta: '搜索完成。' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      }
      const tools = [{ name: 'save', inputSchema: { type: 'object' as const, properties: {} }, execute }]
      const firstRuntime = createHarnessCore({ model, storage, tools })
      let pendingObserved = false
      for await (const event of firstRuntime.runTurn({ sessionId: 'hosted-retry', message: [{ type: 'text', text: 'Save then search' }] })) {
        if (event.type === 'provider_activity') {
          const running = await storage.load('hosted-retry')
          pendingObserved ||= running?.turns.at(-1)?.pendingAssistant?.providerActivities?.length === 1
        }
      }
      const failed = await storage.load('hosted-retry')
      expect(pendingObserved).toBe(true)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(failed?.turns[0]).toMatchObject({ status: 'completed', outcome: { status: 'incomplete' }, samplingCheckpoint: { modelTurn: 2 } })
      const retryOf = failed!.turns[0].samplingCheckpoint!.requestId
      const failedMessage = failed!.messages.find((message) => message.outcome)
      expect(failedMessage?.providerActivities?.[0]?.status).toBe('incomplete')
      expect(failedMessage?.providerContinuation?.data).toEqual({
        outputItems: [
          { type: 'reasoning', encrypted_content: 'retained-native' },
          { type: 'web_search_call', id: 'web', status: 'in_progress' },
        ],
      })
      await closeDatabase()
      storage = createStorage()
      const reopened = await storage.load('hosted-retry')
      expect(reopened).toEqual(failed)
      const retryRuntime = createHarnessCore({ model, storage, tools })
      for await (const _event of retryRuntime.runTurn({ sessionId: 'hosted-retry', retryOf, message: [{ type: 'text', text: 'Save then search' }] })) { /* consume */ }
      const completed = await storage.load('hosted-retry')
      expect(execute).toHaveBeenCalledTimes(1)
      expect(requests).toHaveLength(3)
      expect(requests[2].messages.some((message) => message.toolResult?.callId === 'save-1')).toBe(true)
      expect(JSON.stringify(requests[2].messages)).not.toContain('retained-native')
      expect(completed?.turns).toEqual([
        failed!.turns[0],
        expect.objectContaining({ status: 'completed', inputMessageId: failed!.turns[0].inputMessageId, retryOf }),
      ])
      expect(completed?.messages.filter((message) => message.role === 'user')).toHaveLength(1)
      expect(completed?.messages.find((message) => message.id === failedMessage?.id)).toEqual(failedMessage)
      expect(completed?.messages.at(-1)?.content).toEqual([{ type: 'text', text: '搜索完成。' }])
      const rewrite = planHarnessSessionRegenerate({
        snapshot: completed,
        boundaryMessageId: completed!.messages.at(-1)!.id,
        updatedAt: completed!.updatedAt,
        signal: new AbortController().signal,
      })
      await withSessionOperationLease('hosted-retry', 'history_mutation', async () => {
        await createStorage({ saveOperationOwner: 'history_mutation' }).rewriteSessionHistory(rewrite)
      })
      expect((await storage.load('hosted-retry'))?.turns).toEqual([])
      expect((await storage.load('hosted-retry'))?.messages).toHaveLength(1)
    })

    it('reopens SQLite and restores native continuation and public order without replaying settled tools', async () => {
      createOwnedSession('native-reload')
      const continuation: HarnessProviderContinuation = {
        schemaVersion: 1,
        provider: 'gemini',
        protocol: 'generate-content',
        modelId: 'model-1',
        data: { parts: [{ thoughtSignature: 'opaque-do-not-display', functionCall: { name: 'lookup', args: {} } }] },
      }
      const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'found' }] }))
      const tools = [{ name: 'lookup', inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false as const }, execute }]
      let invocation = 0
      const model: HarnessModel = {
        async *stream(request) {
          if (invocation++ === 0) {
            yield { type: 'reasoning_delta', delta: 'First thought' }
            yield { type: 'text_delta', delta: 'Before tool' }
            yield { type: 'tool_call_delta', callId: 'native-call', name: 'lookup', argumentsDelta: '{}' }
            yield { type: 'reasoning_delta', delta: 'Second thought' }
            yield { type: 'tool_call', call: { id: 'native-call', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'provider_continuation', continuation }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            expect(request.messages.find((message) => message.role === 'assistant')?.providerContinuation).toEqual(continuation)
            yield { type: 'text_delta', delta: 'Answer' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      }
      let runtime = createHarnessCore({ storage: createStorage(), model, tools })
      for await (const event of runtime.runTurn({ sessionId: 'native-reload', modelId: 'model-1', message: [{ type: 'text', text: 'find it' }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
      const stored = await runtime.getSession('native-reload')
      const visible = projectHarnessCoreTranscriptForRenderer('native-reload', getMessages('native-reload'))
      expect(visible[1]?.segments).toBe(JSON.stringify([
        { type: 'thinking', content: 'First thought' },
        { type: 'text', content: 'Before tool' },
        { type: 'tool', toolCallId: 'native-call' },
        { type: 'thinking', content: 'Second thought' },
      ]))
      expect(JSON.stringify(visible)).not.toContain('opaque-do-not-display')
      await closeDatabase()
      runtime = createHarnessCore({ storage: createStorage(), model, tools })
      expect((await runtime.getSession('native-reload'))?.messages).toEqual(stored?.messages)
      expect(projectHarnessCoreTranscriptForRenderer('native-reload', getMessages('native-reload'))).toEqual(visible)
      for await (const event of runtime.runTurn({ sessionId: 'native-reload', message: [{ type: 'text', text: 'continue' }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
      expect(execute).toHaveBeenCalledTimes(1)
    })

    it('keeps legacy envelopes and projection bytes readable while restoring their known thinking', async () => {
      createOwnedSession('core-session')
      const storage = createStorage()
      await storage.save(snapshot({
        revision: 0,
        messages: [textMessage('old-assistant', 'assistant', 'Old answer', 1, { reasoning: 'Old thought' })],
      }), null)
      const before = durableRows('core-session')
      await closeDatabase()
      const restored = await createStorage().load('core-session')
      expect(restored?.messages[0]).not.toHaveProperty('assistantParts')
      expect(restored?.messages[0]).not.toHaveProperty('providerContinuation')
      const visible = projectHarnessCoreTranscriptForRenderer('core-session', getMessages('core-session'))
      expect(JSON.parse(visible[0]!.segments!)).toEqual([
        { type: 'thinking', content: 'Old thought' },
        { type: 'text', content: 'Old answer' },
      ])
      expect(durableRows('core-session')).toEqual(before)
    })
  })
})

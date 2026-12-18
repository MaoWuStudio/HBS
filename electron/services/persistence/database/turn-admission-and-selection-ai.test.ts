// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import {
  SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedRunRequest,
} from '@shared/selection-ai/selectionAiPersistedRun'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import { SelectionAiPersistedRunIdentityRegistry } from '../../chat/selection-ai/selection-ai-persisted-run-identity'
import {
  clearMessages,
  closeDatabase,
  createSession,
  createSessionOnly,
  deleteSession,
  deleteSessions,
  getDb,
  getMessages,
  getSessionById,
  getSessionHistoryRevision,
  getSessionMetadata,
  restoreSessionFromTrash,
  trashSession,
  updateSessionMeta,
} from './app-database'
import {
  admitCanonicalUserTurn,
  CanonicalUserTurnAdmissionError,
  type CanonicalUserTurnAdmissionInput,
  validateCanonicalExistingUserTurn,
} from './canonical-user-turn-admission'
import {
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import {
  admitSelectionAiPersistedRun,
  assertStoredSelectionAiPersistedRunAdmissionInDatabase,
  createSelectionAiPersistedRunRequestDigest,
  deriveSelectionAiPersistedRunMessageIds,
  SelectionAiPersistedRunAdmissionError,
} from './selection-ai-persisted-run-admission'
import { materializeSessionHistoryRollout } from './session-history-lineage'

describe('canonical user turn admission', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-user-turn-db-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function createDraftSession(title = '新对话', transcriptOwner?: 'unassigned_v1' | 'legacy'): void {
    createSession({
      id: 'session-1',
      title,
      createdAt: 1,
      updatedAt: 1,
      ...(transcriptOwner ? { harnessSessionTranscriptOwnerSeed: transcriptOwner } : {}),
    })
  }

  function admission(overrides: Partial<CanonicalUserTurnAdmissionInput> = {}): CanonicalUserTurnAdmissionInput {
    return {
      sessionId: 'session-1',
      messageId: 'user-1',
      displayContent: 'hello from the renderer',
      modelContent: 'provider-visible hello',
      attachments: [{
        type: 'file',
        name: 'note.txt',
        mimeType: 'text/plain',
        content: 'aGk=',
      }],
      ...overrides,
    }
  }

  it('persists an attachment source through database reload and rejects diverged replay sources', async () => {
    createDraftSession()
    const source = { workspacePath: 'F:\\original-project', relativePath: 'note.txt' }
    const input = admission({ attachments: [{ ...admission().attachments[0], source }] })
    admitCanonicalUserTurn(input)
    await closeDatabase()
    const messages = getMessages('session-1')
    expect(JSON.parse(messages[0].attachments!)[0]).toMatchObject({ content: 'aGk=', source })
    expect(admitCanonicalUserTurn(input).status).toBe('replayed')
    expect(() => admitCanonicalUserTurn({
      ...input,
      attachments: [{ ...input.attachments[0], source: { ...source, relativePath: 'changed.txt' } }],
    })).toThrow('chat_user_turn_replay_diverged')
  })

  it('inserts one Main-authored completed user row, ignores extra Renderer fields, and updates the session projection', () => {
    createDraftSession()
    const input = admission({
      displayContent: '12345678901234567890123456789012345678901',
    })
    const forged = { ...input, timestamp: 1, canonicalMetadata: { forgedAuthority: true } }

    const result = admitCanonicalUserTurn(forged)

    expect(result).toMatchObject({
      status: 'inserted',
      sessionId: 'session-1',
      messageCount: 1,
      historyRevision: 1,
      session: {
        id: 'session-1',
        title: '1234567890123456789012345678901234567890...',
        messageCount: 1,
      },
    })
    expect(result.messagePage.messages).toHaveLength(1)
    expect(result.messagePage.messages[0]).toMatchObject({
      id: 'user-1',
      sessionId: 'session-1',
      role: 'user',
      content: input.displayContent,
      historySequence: 1,
      isComplete: 1,
      backendType: null,
      modelId: null,
    })
    expect(result.messagePage.messages[0]!.timestamp).toBeGreaterThan(1)
    expect(JSON.parse(result.messagePage.messages[0]!.attachments!)).toEqual([{
      type: 'file',
      name: 'note.txt',
      mimeType: 'text/plain',
      content: 'aGk=',
      preview: null,
    }])
    expect(JSON.parse(result.messagePage.messages[0]!.metadata!)).toEqual({
      modelContent: input.modelContent,
    })
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(1)
  })

  it('atomically claims an unassigned session for the first legacy user insert and rolls back on failure', () => {
    const draft = { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'original', createdAt: 1 } as const
    createSessionOnly({
      id: 'session-1', title: '新对话', createdAt: 1, updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1', provisionalSessionMetadataSeed: draft,
    })
    getDb().exec(`
      CREATE TRIGGER reject_first_canonical_user
      BEFORE INSERT ON messages
      WHEN NEW.session_id = 'session-1' AND NEW.role = 'user'
      BEGIN
        SELECT RAISE(ABORT, 'forced_user_insert_failure');
      END
    `)
    expect(() => admitCanonicalUserTurn(admission({ attachments: [] }))).toThrow('forced_user_insert_failure')
    expect(getSessionMetadata('session-1')?.[PROVISIONAL_SESSION_METADATA_KEY]).toEqual(draft)
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'session-1')).toBe('unassigned_v1')
    expect(getMessages('session-1')).toHaveLength(0)
    expect(getSessionHistoryRevision('session-1')).toBe(0)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(0)

    getDb().exec('DROP TRIGGER reject_first_canonical_user')
    const result = admitCanonicalUserTurn(admission({ attachments: [] }))
    expect(result.status).toBe('inserted')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'session-1')).toBe('legacy')
    expect(getSessionMetadata('session-1')).not.toHaveProperty(PROVISIONAL_SESSION_METADATA_KEY)
    expect(getMessages('session-1')).toHaveLength(1)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(1)
  })

  it('handles visible title generation across hidden tool rows, custom titles, image-only turns, and emojis', () => {
    createDraftSession()
    appendLegacySessionHistoryForTest('session-1', [{
      id: 'hidden-tool-1',
      sessionId: 'session-1',
      role: 'tool',
      content: 'tool-only transcript state',
      timestamp: 2,
      isComplete: true,
    }])
    const hiddenResult = admitCanonicalUserTurn(admission({ attachments: [] }))
    expect(hiddenResult).toMatchObject({ messageCount: 1, session: { messageCount: 1, title: 'hello from the renderer' } })
    expect(getSessionById('session-1')?.messageCount).toBe(1)

    createSession({ id: 'session-custom', title: 'Custom title', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn(admission({ sessionId: 'session-custom', attachments: [], modelContent: 'hello' }))
    expect(getSessionById('session-custom')?.title).toBe('Custom title')

    createSession({ id: 'session-image', title: 'New Chat', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn(admission({
      sessionId: 'session-image',
      messageId: 'user-image',
      displayContent: '',
      modelContent: '',
      attachments: [{ type: 'image', name: 'map.png', mimeType: 'image/png', content: 'iVBORw0KGgo=' }],
    }))
    expect(getSessionById('session-image')?.title).toBe('New Chat')

    createSession({ id: 'session-emoji', title: '新对话', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn(admission({ sessionId: 'session-emoji', displayContent: `${'a'.repeat(39)}😀b` }))
    expect(getSessionById('session-emoji')?.title).toBe(`${'a'.repeat(39)}😀...`)
  })

  it('replays exact legacy admissions without mutation and refuses re-claiming polluted unassigned rows', () => {
    createDraftSession('新对话', 'legacy')
    const input = admission()
    const inserted = admitCanonicalUserTurn(input)
    const timestamp = getMessages('session-1')[0]!.timestamp

    const replayed = admitCanonicalUserTurn(input)
    expect(replayed).toMatchObject({
      status: 'replayed',
      historyRevision: inserted.historyRevision,
      messageCount: 1,
    })
    expect(getMessages('session-1')[0]!.timestamp).toBe(timestamp)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(1)

    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({
        [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'unassigned_v1' },
      }),
      'session-1',
    )
    expect(() => admitCanonicalUserTurn(input)).toThrow('harness_session_unassigned_transcript_not_empty')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'session-1')).toBe('unassigned_v1')
  })

  it.each([
    ['display content', { displayContent: 'different display content' }],
    ['model content', { modelContent: 'different provider content' }],
    ['attachments', { attachments: [] }],
  ] as const)('fails closed when the same id changes %s', (_label, changed) => {
    createDraftSession()
    const input = admission()
    admitCanonicalUserTurn(input)
    const revision = getSessionHistoryRevision('session-1')

    expect(() => admitCanonicalUserTurn({ ...input, ...changed })).toThrowError(
      expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
        code: 'chat_user_turn_replay_diverged',
      }),
    )
    expect(getSessionHistoryRevision('session-1')).toBe(revision)
    expect(getMessages('session-1')).toHaveLength(1)
  })

  it('validates exact existing-user claims (including attachment-only) and rejects unassigned, divergent, or superseded claims', () => {
    createDraftSession()
    const input = admission()
    admitCanonicalUserTurn(input)
    const revision = getSessionHistoryRevision('session-1')

    expect(() => validateCanonicalExistingUserTurn({
      sessionId: input.sessionId,
      messageId: input.messageId,
      displayContent: input.displayContent,
      modelContent: input.modelContent,
    })).not.toThrow()
    expect(getSessionHistoryRevision('session-1')).toBe(revision)

    for (const changed of [
      { messageId: 'missing-user' },
      { displayContent: 'forged display' },
      { modelContent: 'forged model content' },
    ]) {
      expect(() => validateCanonicalExistingUserTurn({
        sessionId: input.sessionId,
        messageId: input.messageId,
        displayContent: input.displayContent,
        modelContent: input.modelContent,
        ...changed,
      })).toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
        code: 'chat_user_turn_replay_diverged',
      }))
    }

    admitCanonicalUserTurn(admission({ messageId: 'user-2', displayContent: 'later user', modelContent: 'later user', attachments: [] }))
    expect(() => validateCanonicalExistingUserTurn({
      sessionId: input.sessionId,
      messageId: input.messageId,
      displayContent: input.displayContent,
      modelContent: input.modelContent,
    })).toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
      code: 'chat_user_turn_replay_diverged',
    }))

    createSession({ id: 'session-unassigned', title: '新对话', createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    expect(() => validateCanonicalExistingUserTurn({
      sessionId: 'session-unassigned',
      messageId: 'missing-user',
      displayContent: 'not durable',
      modelContent: 'not durable',
    })).toThrow('harness_session_transcript_owner_mismatch:legacy:unassigned_v1')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'session-unassigned')).toBe('unassigned_v1')

    createSession({ id: 'session-att-only', title: '新对话', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn(admission({
      sessionId: 'session-att-only',
      messageId: 'user-att',
      displayContent: '',
      modelContent: '',
      attachments: [{ type: 'image', name: 'map.png', mimeType: 'image/png', content: 'iVBORw0KGgo=' }],
    }))
    expect(() => validateCanonicalExistingUserTurn({
      sessionId: 'session-att-only',
      messageId: 'user-att',
      displayContent: '',
      modelContent: '',
    })).not.toThrow()
  })

  it('rejects ordinary admission and continuation on Selection AI-reserved and trashed sessions', () => {
    createDraftSession()
    const input = admission()
    admitCanonicalUserTurn(input)
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: {} }),
      input.sessionId,
    )
    expect(() => admitCanonicalUserTurn(admission({ messageId: 'user-2' })))
      .toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
        code: 'chat_user_turn_session_reserved',
      }))
    expect(() => validateCanonicalExistingUserTurn({
      sessionId: input.sessionId,
      messageId: input.messageId,
      displayContent: input.displayContent,
      modelContent: input.modelContent,
    })).toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
      code: 'chat_user_turn_session_reserved',
    }))

    createSession({ id: 'session-trashed', title: 'Trashed', createdAt: 1, updatedAt: 1 })
    const trashedInput = admission({ sessionId: 'session-trashed' })
    admitCanonicalUserTurn(trashedInput)
    trashSession('session-trashed')
    expect(() => admitCanonicalUserTurn(admission({ sessionId: 'session-trashed', messageId: 'user-2' })))
      .toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
        code: 'chat_user_turn_session_trashed',
      }))
    expect(() => validateCanonicalExistingUserTurn({
      sessionId: trashedInput.sessionId,
      messageId: trashedInput.messageId,
      displayContent: trashedInput.displayContent,
      modelContent: trashedInput.modelContent,
    })).toThrowError(expect.objectContaining<Partial<CanonicalUserTurnAdmissionError>>({
      code: 'chat_user_turn_session_trashed',
    }))
  })
})

describe('Selection AI persisted-run admission and generic database boundary', () => {
  const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
  const SESSION_ID = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-selection-ai-admission-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function selectionRequest(
    overrides: Partial<SelectionAiPersistedRunRequest> = {},
  ): SelectionAiPersistedRunRequest {
    return {
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: REQUEST_ID,
      newSessionId: SESSION_ID,
      runId: 'documents-run-1',
      surface: 'documents',
      outputMode: 'replacement',
      routeRequest: {
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'gpt-5.6',
        thinkingTier: 'mid',
      },
      selection: {
        text: 'East entrance to cardiology',
        blockIds: ['map-block-1'],
      },
      modelInput: {
        userPrompt: 'Give a concise route from the east entrance to cardiology.',
      },
      context: {
        kind: 'documents',
        documentPath: 'hospital-map.png',
        documentTitle: 'Hospital map',
      },
      ...overrides,
    }
  }

  function freshAuthority(): unknown {
    const ids = [REQUEST_ID, SESSION_ID]
    const identities = new SelectionAiPersistedRunIdentityRegistry({
      now: () => 1_000,
      randomId: () => ids.shift() ?? REQUEST_ID,
    })
    const identity = identities.issue()
    if (!identity) throw new Error('test identity was not issued')
    const consumed = identities.consume({
      requestId: identity.requestId,
      newSessionId: identity.newSessionId,
    })
    if (consumed.status !== 'claimed') throw new Error('test identity was not claimed')
    return consumed.claim
  }

  function countRows(table: string, where = '', value?: string): number {
    const row = getDb().prepare(`SELECT COUNT(*) AS count FROM ${table} ${where}`)
      .get(...(value === undefined ? [] : [value])) as { count: number }
    return row.count
  }

  it('preserves the v1 admission fingerprint and atomically creates session infrastructure and user turn', () => {
    const input = selectionRequest()
    expect(createSelectionAiPersistedRunRequestDigest(input))
      .toBe('e91ce42c0f3deb4b3d9f1ae490b75678a2343784d1d87ac5b5641d66f8d8d0bf')

    const result = admitSelectionAiPersistedRun({
      request: input,
      createAuthority: freshAuthority(),
    }, { now: () => 10_000 })
    const ids = deriveSelectionAiPersistedRunMessageIds(SESSION_ID)

    expect(result).toMatchObject({
      status: 'fresh',
      sessionId: SESSION_ID,
      requestId: REQUEST_ID,
      runId: 'documents-run-1',
      requestDigest: createSelectionAiPersistedRunRequestDigest(input),
      userMessageId: ids.userMessageId,
      assistantMessageId: ids.assistantMessageId,
      timestamp: 10_000,
      messageCount: 1,
      historyRevision: 1,
      session: {
        id: SESSION_ID,
        title: 'Documents Selection AI',
        createdAt: 10_000,
        updatedAt: 10_000,
        messageCount: 1,
      },
    })
    expect(result.messagePage.messages[0]).toMatchObject({
      id: ids.userMessageId,
      sessionId: SESSION_ID,
      role: 'user',
      content: ['Documents 局部 AI', '', '选区：', 'East entrance to cardiology'].join('\n'),
      timestamp: 10_000,
      historySequence: 1,
      isComplete: 1,
      backendType: null,
      modelId: null,
      modelLabel: null,
      providerLabel: null,
    })

    expect(getSessionById(SESSION_ID)?.metadata).toMatchObject({
      localToolSession: true,
      surface: 'documents',
      preferredBackendType: 'native_agent',
      preferredModelId: 'gpt-5.6',
      preferredApiProvider: 'openai',
      preferredThinkingTier: 'mid',
      [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'legacy' },
      selectionAiRun: { runId: 'documents-run-1', surface: 'documents' },
      selectionAiPersistedRun: {
        requestId: REQUEST_ID,
        sessionId: SESSION_ID,
        runId: 'documents-run-1',
        requestDigest: result.requestDigest,
        userMessageId: ids.userMessageId,
        assistantMessageId: ids.assistantMessageId,
      },
    })
    expect(JSON.parse(result.messagePage.messages[0]!.metadata ?? '{}')).toMatchObject({
      selectionAiRunId: 'documents-run-1',
      executionSessionId: SESSION_ID,
      selectionAiPersistedRun: {
        requestDigest: result.requestDigest,
        userMessageId: ids.userMessageId,
        assistantMessageId: ids.assistantMessageId,
      },
    })
    expect(countRows('session_security_instances', 'WHERE session_id = ?', SESSION_ID)).toBe(1)
    expect(countRows('context_compaction_session_history_state', 'WHERE session_id = ?', SESSION_ID)).toBe(1)
    expect(countRows('session_history_heads', 'WHERE session_id = ?', SESSION_ID)).toBe(1)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: SESSION_ID })).toHaveLength(1)
  })

  it.each(['documents', 'plan'] as const)('retains a complete %s anchor set through Main admission, reopen, and digest replay', async surface => {
    const blockIds = Array.from({ length: 1_024 }, (_, index) => `block-${index}`)
    const input = selectionRequest({
      surface,
      selection: { text: 'One short selection.', blockIds },
      context: surface === 'documents'
        ? { kind: 'documents', documentPath: 'A.md' }
        : { kind: 'plan', planId: 'plan-1' },
    })
    const created = admitSelectionAiPersistedRun({ request: input, createAuthority: freshAuthority() }, { now: () => 10_000 })
    expect(created.status).toBe('fresh')
    const rows = getMessages(SESSION_ID)
    expect(rows[0].content).not.toContain('block-1023')
    await closeDatabase()
    const replayed = admitSelectionAiPersistedRun({ request: input }, { now: () => 20_000 })
    expect(replayed).toMatchObject({
      status: 'exact_replay',
      timestamp: 10_000,
      historyRevision: created.historyRevision,
      requestDigest: created.requestDigest,
    })
    expect(getMessages(SESSION_ID)).toEqual(rows)
    const changed = { ...input, selection: { ...input.selection, blockIds: [...blockIds.slice(0, -1), 'different-last-anchor'] } }
    expect(createSelectionAiPersistedRunRequestDigest(changed)).not.toBe(created.requestDigest)
    expect(() => admitSelectionAiPersistedRun({ request: changed }, { now: () => 30_000 })).toThrow()
    expect(getMessages(SESSION_ID)).toEqual(rows)
  })

  it('validates explicit stored admission lookup, rejects wrong session identity, forged Core owner, and divergent digests', () => {
    const input = selectionRequest()
    admitSelectionAiPersistedRun({ request: input, createAuthority: freshAuthority() }, { now: () => 10_000 })
    const database = getDb()

    expect(assertStoredSelectionAiPersistedRunAdmissionInDatabase(database, {
      requestId: REQUEST_ID,
      executionSessionId: SESSION_ID,
      runId: input.runId,
    })).toMatchObject({
      admission: { requestId: REQUEST_ID, sessionId: SESSION_ID, runId: input.runId },
      session: { id: SESSION_ID },
    })
    expect(() => assertStoredSelectionAiPersistedRunAdmissionInDatabase(database, {
      requestId: REQUEST_ID,
      executionSessionId: REQUEST_ID,
      runId: input.runId,
    })).toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
      code: 'selection_ai_persisted_run_replay_diverged',
    }))

    const revision = getSessionHistoryRevision(SESSION_ID)
    expect(() => admitSelectionAiPersistedRun({
      request: selectionRequest({ modelInput: { userPrompt: 'A different semantic request.' } }),
    })).toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
      code: 'selection_ai_persisted_run_replay_diverged',
    }))
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revision)

    const metadata = getSessionById(SESSION_ID)?.metadata ?? {}
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({
        ...metadata,
        [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' },
      }),
      SESSION_ID,
    )
    expect(() => assertStoredSelectionAiPersistedRunAdmissionInDatabase(database, {
      requestId: REQUEST_ID,
      executionSessionId: SESSION_ID,
      runId: input.runId,
    })).toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(() => admitSelectionAiPersistedRun({ request: input }))
      .toThrow('harness_session_transcript_owner_mismatch:legacy:core_v1')
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revision)
  })

  it('rejects missing authority, forged ids, unavailable clock, and rolls back atomically on DB failure', () => {
    const input = selectionRequest()
    expect(() => admitSelectionAiPersistedRun({ request: input }))
      .toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
        code: 'selection_ai_persisted_run_create_authority_required',
      }))
    expect(getSessionById(SESSION_ID)).toBeNull()

    expect(() => admitSelectionAiPersistedRun({
      request: selectionRequest({ requestId: 'renderer-selected-session', newSessionId: 'renderer-selected-session' }),
      createAuthority: freshAuthority(),
    })).toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
      code: 'selection_ai_persisted_run_invalid_request',
    }))

    expect(() => admitSelectionAiPersistedRun({
      request: input,
      createAuthority: freshAuthority(),
    }, { now: () => { throw new Error('clock unavailable') } }))
      .toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
        code: 'selection_ai_persisted_run_timestamp_invalid',
      }))
    expect(getSessionById(SESSION_ID)).toBeNull()

    const database = getDb()
    const createAuthority = freshAuthority()
    database.exec(`
      CREATE TRIGGER reject_selection_ai_user BEFORE INSERT ON messages
      BEGIN SELECT RAISE(ABORT, 'forced_selection_ai_user_failure'); END;
    `)
    expect(() => admitSelectionAiPersistedRun({ request: input, createAuthority }, { now: () => 10_000 }))
      .toThrow('forced_selection_ai_user_failure')
    for (const [table, where] of [
      ['sessions', 'WHERE id = ?'],
      ['session_security_instances', 'WHERE session_id = ?'],
      ['context_compaction_session_history_state', 'WHERE session_id = ?'],
      ['session_history_heads', 'WHERE session_id = ?'],
      ['session_history_rollouts', 'WHERE session_id = ?'],
      ['messages', 'WHERE session_id = ?'],
    ] as const) {
      expect(countRows(table, where, SESSION_ID), table).toBe(0)
    }

    database.exec('DROP TRIGGER reject_selection_ai_user')
    const first = admitSelectionAiPersistedRun({ request: input, createAuthority }, { now: () => 11_000 })
    const second = admitSelectionAiPersistedRun({ request: input }, { now: () => 20_000 })
    expect([first.status, second.status]).toEqual(['fresh', 'exact_replay'])
    expect(countRows('sessions', 'WHERE id = ?', SESSION_ID)).toBe(1)

    const partialSessionId = '33333333-3333-4333-8333-333333333333'
    database.prepare('INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata) VALUES (?, ?, 1, 1, 0, NULL)')
      .run(partialSessionId, 'partial')
    expect(() => admitSelectionAiPersistedRun({
      request: selectionRequest({ newSessionId: partialSessionId }),
    })).toThrowError(expect.objectContaining<Partial<SelectionAiPersistedRunAdmissionError>>({
      code: 'selection_ai_persisted_run_replay_diverged',
    }))
    expect(countRows('session_security_instances', 'WHERE session_id = ?', partialSessionId)).toBe(0)
  })

  it('enforces Selection AI marker protection, active deletion blocks, and terminal privacy deletion', () => {
    const marker = Object.freeze({
      schemaVersion: '2026-08-28.selection-ai-persisted-run.v1',
      requestDigest: `sha256:${'a'.repeat(64)}`,
      assistantMessageId: 'selection-ai-assistant',
    })
    const installMarker = (sessionId: string) => {
      const metadata = {
        ...(getSessionMetadata(sessionId) ?? {}),
        [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: marker,
      }
      getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), sessionId)
    }

    createSession({
      id: 'selection-ai-1',
      title: 'Selection AI',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        rendererOwned: 'initial',
        [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { forged: true },
      },
    })
    expect(getSessionMetadata('selection-ai-1')).toEqual({ rendererOwned: 'initial' })

    installMarker('selection-ai-1')
    updateSessionMeta('selection-ai-1', { metadata: { rendererOwned: 'updated' } })
    expect(getSessionMetadata('selection-ai-1')).toEqual({
      rendererOwned: 'updated',
      [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: marker,
    })
    createSession({
      id: 'selection-ai-1',
      title: 'Generic upsert attempt',
      createdAt: 1,
      updatedAt: 2,
      metadata: { rendererOwned: 'create-upsert' },
    })
    expect(getSessionMetadata('selection-ai-1')).toEqual({
      rendererOwned: 'create-upsert',
      [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: marker,
    })

    createSession({ id: 'ordinary-1', title: 'ordinary-1', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('selection-ai-1', [{
      id: 'selection-ai-user',
      sessionId: 'selection-ai-1',
      role: 'user',
      content: 'authoritative Selection AI input',
      timestamp: 2,
      isComplete: true,
    }])
    expect(() => trashSession('selection-ai-1')).toThrow('selection_ai_persisted_run_active_deletion_forbidden')
    expect(() => clearMessages('selection-ai-1')).toThrow('selection_ai_persisted_run_generic_history_rewrite_forbidden')
    expect(() => deleteSession('selection-ai-1')).toThrow('selection_ai_persisted_run_active_deletion_forbidden')
    expect(() => deleteSessions(['ordinary-1', 'selection-ai-1'])).toThrow('selection_ai_persisted_run_active_deletion_forbidden')
    expect(getSessionById('ordinary-1')).not.toBeNull()
    expect(getMessages('selection-ai-1').map((message) => message.id)).toEqual(['selection-ai-user'])

    createSession({ id: 'trashed-selection-ai', title: 'trashed', createdAt: 1, updatedAt: 1 })
    trashSession('trashed-selection-ai')
    installMarker('trashed-selection-ai')
    expect(restoreSessionFromTrash('trashed-selection-ai').id).toBe('trashed-selection-ai')

    createSession({ id: 'terminal-selection-ai', title: 'terminal', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('terminal-selection-ai', [{
      id: 'selection-ai-assistant',
      sessionId: 'terminal-selection-ai',
      role: 'assistant',
      content: 'done',
      timestamp: 2,
      isComplete: true,
    }])
    installMarker('terminal-selection-ai')
    expect(trashSession('terminal-selection-ai').id).toBe('terminal-selection-ai')
    deleteSession('terminal-selection-ai')
    expect(getSessionById('terminal-selection-ai')).toBeNull()
  })
})

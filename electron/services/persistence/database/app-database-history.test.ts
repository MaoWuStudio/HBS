// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  clearMessages,
  closeDatabase,
  createSession,
  createSessionBranchThrough,
  deleteSession,
  deleteSessions,
  editSessionUserMessageAndTruncate,
  ensureSessionExists,
  getDb,
  getMessageHistoryPosition,
  getMessagePage,
  getMessages,
  getMessagesAfterHistorySequence,
  getMessagesByIds,
  getSessionById,
  getSessionHistoryRevision,
  resolveDatabasePath,
  truncateSessionMessagesFrom,
  type DbMessage,
} from './app-database'
import {
  CONTEXT_COMPACTION_CHECKPOINT_KIND,
  CONTEXT_COMPACTION_PROJECTION_KEY,
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
} from './context-compaction-schema'
import { insertContextCompactionCheckpointForTest } from './test-support/context-compaction-test-fixtures'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import { MainProviderUserContentProjectionStore } from './main-provider-user-content-store'
import {
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import type { SessionHistoryLineageMessage } from './session-history-lineage-codec'
import {
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
} from './session-history-lineage-schema'
import { createOptionalProviderTranscriptTable } from './test-support/optional-provider-transcript'
import { getMainSessionRuntimeAuthorityGeneration } from '../session-runtime-authority-lifecycle'
import {
  loadMainProviderVisibleHistoryFromDatabase,
  loadMainProviderWorkingHistoryFromDatabase,
} from '../../chat/history/main-provider-history'

function message(id: string, content: string, timestamp: number): DbMessage {
  return { id, sessionId: 'session-1', role: id.startsWith('u') ? 'user' : 'assistant', content, timestamp, isComplete: true }
}

function createHistorySession(): void {
  createSession({ id: 'session-1', title: 'History', createdAt: 1, updatedAt: 1 })
}

function historyMessages(count: number, sessionId = 'session-1'): DbMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const sequence = index + 1
    return {
      id: `m${sequence}`,
      sessionId,
      role: sequence % 2 === 1 ? 'user' : 'assistant',
      content: `message ${sequence}`,
      timestamp: sequence,
      isComplete: true,
      metadata: JSON.stringify({ sourceSequence: sequence }),
    }
  })
}

function normalizedHistorySnapshot(item: DbMessage | SessionHistoryLineageMessage) {
  return {
    id: item.id,
    sessionId: item.sessionId,
    role: item.role,
    content: item.content,
    backendType: item.backendType ?? null,
    modelId: item.modelId ?? null,
    modelLabel: item.modelLabel ?? null,
    providerLabel: item.providerLabel ?? null,
    thinking: item.thinking ?? null,
    timestamp: item.timestamp,
    historySequence: item.historySequence ?? null,
    isComplete: Boolean(item.isComplete),
    agentName: item.agentName ?? null,
    segments: item.segments ?? null,
    toolCalls: item.toolCalls ?? null,
    attachments: item.attachments ?? null,
    metadata: item.metadata ?? null,
  }
}

function expectProjectionMatchesCurrentRollout(sessionId: string): void {
  expect(getMessages(sessionId).map(normalizedHistorySnapshot)).toEqual(
    materializeSessionHistoryRollout(getDb(), { sessionId }).map(normalizedHistorySnapshot),
  )
}

function insertCheckpoint(id: string, prefixEndSequence: number): void {
  getDb().prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
      created_at, updated_at, checkpoint_kind, prefix_end_sequence,
      prefix_end_message_id, source_history_revision, projection_key
    ) VALUES (?, ?, NULL, '{}', 2, 1, 1, ?, ?, ?, ?, 'default')
  `).run('session-1', id, CONTEXT_COMPACTION_CHECKPOINT_KIND, prefixEndSequence, `m${prefixEndSequence}`, getSessionHistoryRevision('session-1'))
}

function checkpointIds(sessionId = 'session-1'): string[] {
  return (getDb().prepare(`
    SELECT segment_id AS segmentId
    FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
    ORDER BY prefix_end_sequence ASC
  `).all(sessionId) as Array<{ segmentId: string }>).map((row) => row.segmentId)
}

function buildCompactionSegment(params: {
  id: string
  prefixEndSequence: number
  sourceHistoryRevision: number
  retainedTailMessageCount: number
  summary: string
  trigger?: 'auto_budget' | 'manual'
  createdBy?: 'agent' | 'user'
  createdAtMs: number
  sourceMessageCount?: number
  summarizedStartIndex?: number
  summarizedEndIndexExclusive?: number
  summarizedMessageCount?: number
  droppedPrefixMessageCount?: number
  retainedMessageRefs?: Array<{ messageId: string; historySequence: number }>
  unsummarizedPrefixRefs?: Array<{ messageId: string; historySequence: number }>
  retainedMessageContentOverrides?: Array<{ messageId: string; historySequence: number; content: string }>
  parentSegmentId?: string
}) {
  return {
    version: 1,
    id: params.id,
    sessionId: 'session-1',
    channel: 'active_compaction' as const,
    trigger: params.trigger ?? 'auto_budget',
    scope: 'message_range' as const,
    createdAt: new Date(params.createdAtMs).toISOString(),
    createdBy: params.createdBy ?? 'agent',
    sourceRefs: [{ kind: 'message' as const, id: `m${params.prefixEndSequence}` }],
    summaryCoverage: {
      sourceMessageCount: params.sourceMessageCount ?? params.prefixEndSequence,
      summarizedStartIndex: params.summarizedStartIndex ?? 0,
      summarizedEndIndexExclusive: params.summarizedEndIndexExclusive ?? params.prefixEndSequence,
      summarizedMessageCount: params.summarizedMessageCount ?? params.prefixEndSequence,
      droppedPrefixMessageCount: params.droppedPrefixMessageCount ?? 0,
    },
    summary: params.summary,
    replacementCheckpoint: {
      kind: 'history-replacement' as const,
      sourceHistoryRevision: params.sourceHistoryRevision,
      prefixEndSequence: params.prefixEndSequence,
      prefixEndMessageId: `m${params.prefixEndSequence}`,
      rawHistoryPrefixMessageCount: params.prefixEndSequence,
      retainedTailMessageCount: params.retainedTailMessageCount,
      projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY,
      ...(params.retainedMessageRefs ? { retainedMessageRefs: params.retainedMessageRefs } : {}),
      ...(params.unsummarizedPrefixRefs ? { unsummarizedPrefixRefs: params.unsummarizedPrefixRefs } : {}),
      ...(params.retainedMessageContentOverrides ? { retainedMessageContentOverrides: params.retainedMessageContentOverrides } : {}),
      ...(params.parentSegmentId ? { parentSegmentId: params.parentSegmentId } : {}),
    },
  }
}

describe('application database message history contract', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-history-db-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('initializes authority rows atomically, isolates missing heads, and never publishes a partial DB handle', async () => {
    const databasePath = resolveDatabasePath()
    const malformed = new Database(databasePath)
    malformed.exec('CREATE VIEW sessions AS SELECT 1 AS id')
    malformed.close()
    expect(() => getDb()).toThrow()
    fs.rmSync(databasePath, { force: true })
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()).toEqual({ name: 'sessions' })

    createHistorySession()
    expect(getSessionHistoryLineageHead(getDb(), 'session-1')).toMatchObject({ sessionId: 'session-1', endOrdinalExclusive: 0 })
    expect(getDb().prepare(`SELECT operation_kind AS operationKind FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE session_id = ?`).get('session-1'))
      .toEqual({ operationKind: 'initial' })

    ensureSessionExists({ id: 'session-ensured', title: 'Ensured history', createdAt: 4, updatedAt: 4 })
    expect(getDb().prepare('SELECT instance_id AS instanceId FROM session_security_instances WHERE session_id = ?').get('session-ensured'))
      .toMatchObject({ instanceId: expect.stringMatching(/^[a-f0-9]{32}$/u) })
    expect(getDb().prepare(`SELECT revision, next_sequence AS nextSequence FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} WHERE session_id = ?`).get('session-ensured'))
      .toEqual({ revision: 0, nextSequence: 1 })
    expect(getSessionHistoryLineageHead(getDb(), 'session-ensured')).toMatchObject({ sessionId: 'session-ensured', endOrdinalExclusive: 0 })

    appendLegacySessionHistoryForTest('session-1', [message('u1', 'retained', 20)])
    createSession({ id: 'damaged', title: 'Damaged', createdAt: 1, updatedAt: 1 })
    getDb().prepare(`DELETE FROM ${SESSION_HISTORY_HEADS_TABLE} WHERE session_id = ?`).run('damaged')
    expect(() => createSession({ id: 'damaged', title: 'Must not repair', createdAt: 2, updatedAt: 2 })).toThrow(/missing its history head/u)
    expect(() => ensureSessionExists({ id: 'damaged' })).toThrow(/missing its history head/u)

    await closeDatabase()
    expect(getMessagePage({ sessionId: 'session-1' }).messages).toMatchObject([{ id: 'u1', content: 'retained' }])
    expect(() => getMessagePage({ sessionId: 'damaged' })).toThrow(/missing its history head/u)
    expect(getSessionById('damaged')?.title).toBe('Damaged')
  })

  it('reads append-only positions consistently and scopes message identities per session', () => {
    createHistorySession()
    createSession({ id: 'session-2', title: 'Other', createdAt: 1, updatedAt: 1 })
    expect(getSessionHistoryRevision('session-1')).toBe(0)

    appendLegacySessionHistoryForTest('session-1', [message('u1', 'first', 20), message('shared-id', 'session one projection', 10)])
    appendLegacySessionHistoryForTest('session-2', [{ ...message('shared-id', 'owned elsewhere', 2), sessionId: 'session-2' }])

    createSession({ id: 'session-1', title: 'Metadata refresh', createdAt: 1, updatedAt: 21 })
    expect(getSessionById('session-1')?.messageCount).toBe(2)
    expect(getSessionHistoryRevision('session-1')).toBe(2)
    expect(getMessages('session-1').map((item) => [item.id, item.historySequence, item.content])).toEqual([
      ['u1', 1, 'first'],
      ['shared-id', 2, 'session one projection'],
    ])
    expect(getMessages('session-2').map((item) => [item.id, item.content])).toEqual([['shared-id', 'owned elsewhere']])
    expect(getMessagesAfterHistorySequence('session-1', 1).map((item) => item.id)).toEqual(['shared-id'])
    expect(getMessagesByIds('session-1', ['shared-id', 'u1']).map((item) => item.id)).toEqual(['u1', 'shared-id'])
    expect(getMessageHistoryPosition('session-1', 'shared-id')).toEqual({ messageId: 'shared-id', historySequence: 2 })
    expect(getMessagePage({ sessionId: 'session-1', beforeMessageId: 'shared-id', limit: 1 })).toMatchObject({
      messages: [{ id: 'u1', historySequence: 1 }],
      hasMore: false,
    })
  })

  it('edits durable anchors across 150-message histories, allows attachment-only edits, rejects empty text, and retires provider transcripts', () => {
    createHistorySession()
    appendLegacySessionHistoryForTest('session-1', historyMessages(150))
    const projectionStore = new MainProviderUserContentProjectionStore(() => getDb())
    const firstProjection = projectionStore.commitVerified({
      sessionId: 'session-1', messageId: 'm119', historySequence: 119, expectedHistoryRevision: 150,
      expectedPersistedContent: 'message 119', summarySafeContent: 'message 119',
      providerContent: 'message 119\n<runtime_context_hydration>preserved</runtime_context_hydration>', now: 151,
    })
    projectionStore.commitVerified({
      sessionId: 'session-1', messageId: 'm121', historySequence: 121, expectedHistoryRevision: firstProjection.historyRevision,
      expectedPersistedContent: 'message 121', summarySafeContent: 'message 121',
      providerContent: 'message 121\n<runtime_context_hydration>stale</runtime_context_hydration>', now: 151,
    })
    insertCheckpoint('safe-prefix', 80)
    insertCheckpoint('covered-prefix', 130)
    const historyBeforeEdit = getSessionHistoryLineageHead(getDb(), 'session-1')

    const result = editSessionUserMessageAndTruncate({ sessionId: 'session-1', messageId: 'm121', content: 'edited durable message 121', timestamp: 200 })
    const persisted = getMessages('session-1')
    expect(result).toMatchObject({ sessionId: 'session-1', messageCount: 121, historyRevision: 153 })
    expect(persisted).toHaveLength(121)
    expect(persisted[53]).toMatchObject({ id: 'm54', content: 'message 54' })
    expect(persisted.at(-1)).toMatchObject({ id: 'm121', content: 'edited durable message 121', historySequence: 121 })
    expect(checkpointIds()).toEqual(['safe-prefix'])
    expect(getDb().prepare(`SELECT message_id AS messageId FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} WHERE session_id = ? ORDER BY history_sequence ASC`).all('session-1'))
      .toEqual([{ messageId: 'm119' }])
    expect(getSessionHistoryLineageHead(getDb(), 'session-1').rolloutId).not.toBe(historyBeforeEdit.rolloutId)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1', rolloutId: historyBeforeEdit.rolloutId, endOrdinalExclusive: historyBeforeEdit.endOrdinalExclusive })).toHaveLength(150)
    expectProjectionMatchesCurrentRollout('session-1')

    // Attachment-only edit succeeds; plain empty edit fails.
    createSession({ id: 'att-only', title: 'Att', createdAt: 1, updatedAt: 1 })
    const attachments = JSON.stringify([{ type: 'image', name: 'hospital-map.png', mimeType: 'image/png', content: 'aGVsbG8=' }])
    appendLegacySessionHistoryForTest('att-only', [
      { ...message('u1', '', 1), sessionId: 'att-only', attachments },
      { ...message('a1', 'old directions', 2), sessionId: 'att-only' },
    ])
    expect(editSessionUserMessageAndTruncate({ sessionId: 'att-only', messageId: 'u1', content: '   ', timestamp: 3 }))
      .toMatchObject({ sessionId: 'att-only', messageCount: 1 })
    expect(getMessages('att-only')).toMatchObject([{ id: 'u1', content: '', attachments, historySequence: 1 }])
    expectProjectionMatchesCurrentRollout('att-only')

    createSession({ id: 'plain-empty', title: 'Plain', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('plain-empty', [{ ...message('u1', 'original prompt', 1), sessionId: 'plain-empty' }])
    expect(() => editSessionUserMessageAndTruncate({ sessionId: 'plain-empty', messageId: 'u1', content: '   ', timestamp: 2 }))
      .toThrow('Edited user message content cannot be empty.')

    // Rewriting history clears durable provider resume tokens and transcript tables.
    createSession({
      id: 'provider-retire', title: 'Retire', createdAt: 1, updatedAt: 1,
      metadata: { rendererOwned: 'preserved', providerSessionState: { provider: 'claude', resumeToken: 'stale' }, providerRuntimeStateV1: { provider: 'claude', resumeToken: 'stale' } },
    })
    appendLegacySessionHistoryForTest('provider-retire', historyMessages(3, 'provider-retire'))
    createOptionalProviderTranscriptTable(getDb())
    getDb().exec(`
      CREATE TABLE IF NOT EXISTS anthropic_messages_provider_transcripts (session_id TEXT NOT NULL, provider TEXT NOT NULL, endpoint_fingerprint TEXT NOT NULL, model TEXT NOT NULL, profile TEXT NOT NULL, transcript_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS openai_responses_provider_transcripts (session_id TEXT NOT NULL, provider TEXT NOT NULL, endpoint_fingerprint TEXT NOT NULL, model TEXT NOT NULL, profile TEXT NOT NULL, transcript_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `)
    for (const table of ['openai_compatible_provider_transcripts', 'anthropic_messages_provider_transcripts', 'openai_responses_provider_transcripts']) {
      const hasCred = (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === 'credential_key_id')
      const cols = ['session_id', 'provider', 'endpoint_fingerprint', ...(hasCred ? ['credential_key_id'] : []), 'model', 'profile', 'transcript_json', 'updated_at']
      const vals = ['provider-retire', table, 'ep', ...(hasCred ? ['cred'] : []), 'model', 'profile', '{}', 1]
      getDb().prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals)
    }
    editSessionUserMessageAndTruncate({ sessionId: 'provider-retire', messageId: 'm3', content: 'edited message 3' })
    expect(getSessionById('provider-retire')?.metadata).toEqual({ rendererOwned: 'preserved' })
    for (const table of ['openai_compatible_provider_transcripts', 'anthropic_messages_provider_transcripts', 'openai_responses_provider_transcripts']) {
      expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE session_id = 'provider-retire'`).get()).toEqual({ count: 0 })
    }
  })

  it('truncates, regenerates, and reverts across unloaded renderer windows while keeping intermediate durable messages', () => {
    createHistorySession()
    const messages = historyMessages(150)
    messages[138] = { ...messages[138]!, metadata: JSON.stringify({ sourceSequence: 139, modelContent: 'legacy model prompt' }) }
    appendLegacySessionHistoryForTest('session-1', messages)
    new MainProviderUserContentProjectionStore(() => getDb()).commitVerified({
      sessionId: 'session-1', messageId: 'm139', historySequence: 139, expectedHistoryRevision: 150,
      expectedPersistedContent: 'message 139', summarySafeContent: 'canonical quoted model prompt',
      providerContent: 'canonical quoted model prompt\n<runtime_context_hydration>old</runtime_context_hydration>', now: 151,
    })
    insertCheckpoint('safe-prefix', 96)
    insertCheckpoint('covered-prefix', 140)
    const beforeRegenerate = getSessionHistoryLineageHead(getDb(), 'session-1')

    const regen = truncateSessionMessagesFrom({ sessionId: 'session-1', messageId: 'm140', timestamp: 200, prepareReplayUser: true })
    expect(regen).toMatchObject({
      sessionId: 'session-1',
      messageCount: 139,
      replayUser: { id: 'm139', content: 'message 139', modelContent: 'canonical quoted model prompt' },
    })
    // Keep the user message that starts the oldest visible turn.
    expect(regen.messagePage.messages).toHaveLength(65)
    expect(regen.messagePage).toMatchObject({ firstHistorySequence: 75, lastHistorySequence: 139, hasMore: true })
    expect(regen.messagePage.messages.map(row => row.id)).toEqual(messages.slice(74, 139).map(row => row.id))
    expect(regen.messagePage.messages[0]).toMatchObject({ id: 'm75', role: 'user' })
    expect(checkpointIds()).toEqual(['safe-prefix'])
    expect(JSON.parse(getMessagesByIds('session-1', ['m139'])[0]?.metadata ?? '{}')).not.toHaveProperty('modelContent')
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1', rolloutId: beforeRegenerate.rolloutId, endOrdinalExclusive: beforeRegenerate.endOrdinalExclusive })).toHaveLength(150)
    expectProjectionMatchesCurrentRollout('session-1')

    // Anchors outside the latest renderer window work for both regenerate and plain delete.
    expect(getMessagePage({ sessionId: 'session-1' }).messages.some((item) => item.id === 'm21')).toBe(false)
    const deleted = truncateSessionMessagesFrom({ sessionId: 'session-1', messageId: 'm21', prepareReplayUser: false, timestamp: 201 })
    expect(deleted.replayUser).toBeUndefined()
    expect(deleted).toMatchObject({ messageCount: 20, messagePage: { hasMore: false, firstHistorySequence: 1, lastHistorySequence: 20 } })
    const earlierRegen = truncateSessionMessagesFrom({ sessionId: 'session-1', messageId: 'm20', prepareReplayUser: true, timestamp: 202 })
    expect(earlierRegen).toMatchObject({ messageCount: 19, replayUser: { id: 'm19', content: 'message 19' } })
    expectProjectionMatchesCurrentRollout('session-1')

    // Keeps intermediate system messages between replay user and regenerated assistant.
    createSession({ id: 'mid-system', title: 'Mid', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('mid-system', [
      { ...message('u1', 'prompt', 1), sessionId: 'mid-system' },
      { id: 'system-between', sessionId: 'mid-system', role: 'system', content: 'durable observation', timestamp: 2, isComplete: true },
      { ...message('a1', 'answer', 3), sessionId: 'mid-system' },
    ])
    truncateSessionMessagesFrom({ sessionId: 'mid-system', messageId: 'a1', prepareReplayUser: true, timestamp: 4 })
    expect(getMessages('mid-system').map((item) => item.id)).toEqual(['u1', 'system-between'])
    expectProjectionMatchesCurrentRollout('mid-system')
  })

  it('shares tool-rich branch snapshots, supports independent suffixes/edits, and survives source clear and deletion', () => {
    createHistorySession()
    const providerToolCallRef = {
      schemaVersion: 1, authority: 'host-provider-transcript', protocol: 'openai-responses',
      transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 3, toolCallId: 'provider-call-source',
    }
    appendLegacySessionHistoryForTest('session-1', [
      message('u1', 'inspect the source', 1),
      {
        id: 'a1', sessionId: 'session-1', role: 'assistant', content: 'The inspection completed.', timestamp: 2, isComplete: true,
        segments: JSON.stringify([
          { type: 'text', content: 'The inspection completed.' },
          { type: 'tool', toolCallId: 'provider-call-source', providerToolCallRef },
          { type: 'runtime-capability', itemId: 'runtime-source-item' },
        ]),
        toolCalls: JSON.stringify([{
          id: 'provider-call-source', name: 'read_file', arguments: { path: 'README.md', sessionId: 'session-1', executionId: 'execution-source' },
          argumentsJson: '{"path":"README.md"}', status: 'completed', result: 'portable tool result text',
          providerToolCallRef, executionProvenance: 'provider_observed', providerName: 'source-provider',
        }]),
        attachments: JSON.stringify([{ type: 'file', name: 'README.md', content: 'portable attachment text', sessionId: 'session-1' }]),
        metadata: JSON.stringify({
          sourceSequence: 2,
          runtimeCapabilityChain: {
            items: [{
              id: 'runtime-source-item', traceId: 'trace-source', capabilityId: 'builtin:read_file', capabilityName: 'read_file',
              capabilityKind: 'builtin.tool', status: 'completed', ok: true, timestamp: 2, providerToolCallRef,
              outputSummary: { text: 'portable summary text', sessionId: 'session-1' },
              modelVisibleResult: {
                schemaVersion: 1, type: 'runtime_capability_result', source: 'runtime_capability_execution',
                messageId: 'a1', chainItemId: 'runtime-source-item', executionId: 'execution-source',
                capabilityId: 'builtin:read_file', capabilityName: 'read_file', capabilityKind: 'builtin.tool',
                status: 'completed', ok: true, recordedAt: 2, resultState: 'content', truncated: false,
                content: 'portable runtime result text', contentKind: 'file_content',
                approvalEvidence: { executionId: 'execution-source' },
              },
            }],
          },
          runtimeTraceSnapshot: { traceId: 'trace-source', sessionId: 'session-1', events: [{ id: 'execution-source' }] },
        }),
      },
      message('u2', 'second prompt', 3),
      message('a2', 'second answer', 4),
    ])

    createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-child', title: 'Child', createdAt: 5, updatedAt: 5 },
      throughMessageId: 'a2',
      timestamp: 5,
    })
    const sourceAssistant = getMessages('session-1')[1]!
    rebuildCompletedMessageProjectionFromCurrentRollout(getDb(), 'session-child')
    const branchAssistant = getMessages('session-child')[1]!
    expect(branchAssistant.segments).toBe(sourceAssistant.segments)
    expect(branchAssistant.toolCalls).toBe(sourceAssistant.toolCalls)
    expect(branchAssistant.attachments).toBe(sourceAssistant.attachments)
    expect(branchAssistant.metadata).toBe(sourceAssistant.metadata)

    // Independent suffix & multi-level grandchild survive deleting the intermediate parent and clearing/deleting the root.
    appendLegacySessionHistoryForTest('session-child', [{ id: 'child-user', sessionId: 'session-child', role: 'user', content: 'child suffix', timestamp: 6, isComplete: true }])
    createSessionBranchThrough({
      sourceSessionId: 'session-child',
      targetSession: { id: 'session-grandchild', title: 'Grandchild', createdAt: 7, updatedAt: 7 },
      throughMessageId: 'child-user',
      timestamp: 7,
    })
    editSessionUserMessageAndTruncate({ sessionId: 'session-child', messageId: 'u2', content: 'edited inherited prompt', timestamp: 8 })
    expect(getMessages('session-child').map((m) => [m.id, m.content])).toEqual([['u1', 'inspect the source'], ['a1', 'The inspection completed.'], ['u2', 'edited inherited prompt']])
    expect(getMessages('session-1').map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2'])

    expect(() => clearMessages('session-1')).not.toThrow()
    expect(deleteSessions(['session-1'])).toBe(1)
    expect(() => deleteSession('session-child')).not.toThrow()
    expect(getMessages('session-grandchild').map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2', 'child-user'])
    expectProjectionMatchesCurrentRollout('session-grandchild')
  })

  it.each<{
    name: string
    setup: () => { targetId: string; throughMessageId: string }
    expectedError: RegExp | string
  }>([
    {
      name: 'missing history state',
      setup: () => {
        appendLegacySessionHistoryForTest('session-1', [message('m1', 'source', 1)])
        getDb().prepare(`DELETE FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} WHERE session_id = 'session-1'`).run()
        return { targetId: 'branch-missing-state', throughMessageId: 'm1' }
      },
      expectedError: /missing its message history state/u,
    },
    {
      name: 'incomplete assistant boundary',
      setup: () => {
        appendLegacySessionHistoryForTest('session-1', [{
          id: 'assistant-running', sessionId: 'session-1', role: 'assistant', content: 'running', timestamp: 1, isComplete: false,
          toolCalls: JSON.stringify([{ id: 'pending-tool', name: 'read_file', arguments: {}, status: 'running' }]),
        }])
        return { targetId: 'branch-incomplete-assistant', throughMessageId: 'assistant-running' }
      },
      expectedError: 'must be complete',
    },
    {
      name: 'incomplete user boundary',
      setup: () => {
        appendLegacySessionHistoryForTest('session-1', [{
          id: 'user-running', sessionId: 'session-1', role: 'user', content: 'persisting', timestamp: 1, isComplete: false,
        }])
        return { targetId: 'branch-incomplete-user', throughMessageId: 'user-running' }
      },
      expectedError: 'must be complete',
    },
    {
      name: 'corrupt user-content projection sidecar',
      setup: () => {
        appendLegacySessionHistoryForTest('session-1', [message('u1', 'display', 1), message('a1', 'done', 2)])
        new MainProviderUserContentProjectionStore(() => getDb()).commitVerified({
          sessionId: 'session-1', messageId: 'u1', historySequence: 1, expectedHistoryRevision: 2,
          expectedPersistedContent: 'display', summarySafeContent: 'safe', providerContent: 'provider', now: 3,
        })
        getDb().prepare(`UPDATE ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} SET summary_safe_content_hash = 'sha256:corrupt' WHERE session_id = 'session-1'`).run()
        return { targetId: 'branch-corrupt-sidecar', throughMessageId: 'a1' }
      },
      expectedError: 'failed integrity validation',
    },
    {
      name: 'non-conversation system boundary',
      setup: () => {
        appendLegacySessionHistoryForTest('session-1', [{ id: 'system-boundary', sessionId: 'session-1', role: 'system', content: 'UI status', timestamp: 1, isComplete: true }])
        return { targetId: 'branch-system-role', throughMessageId: 'system-boundary' }
      },
      expectedError: 'cannot be used as a session branch boundary',
    },
  ])('rejects branching on $name without creating target or revoking authority', ({ setup, expectedError }) => {
    createHistorySession()
    const { targetId, throughMessageId } = setup()
    const generation = getMainSessionRuntimeAuthorityGeneration(targetId)

    expect(() => createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: targetId, title: 'Must not exist', createdAt: 10, updatedAt: 10 },
      throughMessageId,
      timestamp: 10,
    })).toThrow(expectedError)

    expect(getMainSessionRuntimeAuthorityGeneration(targetId)).toBe(generation)
    expect(getSessionById(targetId)).toBeNull()
  })

  it('rejects existing target id conflicts and rolls back target rows atomically on clone failure', () => {
    createHistorySession()
    appendLegacySessionHistoryForTest('session-1', historyMessages(6))
    createSession({ id: 'session-conflict', title: 'Existing target', createdAt: 10, updatedAt: 10 })
    const generation = getMainSessionRuntimeAuthorityGeneration('session-conflict')
    expect(() => createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-conflict', title: 'Must not overwrite', createdAt: 20, updatedAt: 20 },
      throughMessageId: 'm4',
      timestamp: 20,
    })).toThrow('already exists')
    expect(getMainSessionRuntimeAuthorityGeneration('session-conflict')).toBe(generation)
    expect(getSessionById('session-conflict')).toMatchObject({ title: 'Existing target', messageCount: 0 })

    const sourceRevision = getSessionHistoryRevision('session-1')
    getDb().exec(`
      CREATE TEMP TRIGGER force_branch_clone_failure BEFORE INSERT ON messages
      WHEN NEW.session_id = 'session-rollback' BEGIN SELECT RAISE(ABORT, 'forced_branch_clone_failure'); END;
    `)
    expect(() => createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-rollback', title: 'Rolled back', createdAt: 30, updatedAt: 30 },
      throughMessageId: 'm6',
      timestamp: 30,
    })).toThrow('forced_branch_clone_failure')
    expect(getSessionById('session-rollback')).toBeNull()
    expect(getSessionHistoryRevision('session-1')).toBe(sourceRevision)
    for (const table of [
      'session_security_instances',
      CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
      SESSION_HISTORY_HEADS_TABLE,
      SESSION_HISTORY_ROLLOUTS_TABLE,
      'messages',
    ]) {
      expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE session_id = ?`).get('session-rollback'), table)
        .toEqual({ count: 0 })
    }
  })
})

describe('application database branch context-compaction contract', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-branch-compaction-db-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('rebinds portable projections and compaction chains beyond the 64-row renderer page without leaking source-only overrides', () => {
    createHistorySession()
    appendLegacySessionHistoryForTest('session-1', historyMessages(100))
    const projectionStore = new MainProviderUserContentProjectionStore(() => getDb())
    const portableCheckpointContent = `message 79\n${'portable context '.repeat(30_000)}`
    const sourceRetainedOverride = `message 79\n${'source-only '.repeat(6_000)}<runtime_context_hydration>checkpoint source authority</runtime_context_hydration>`
    const portableProj = projectionStore.commitVerified({
      sessionId: 'session-1', messageId: 'm79', historySequence: 79, expectedHistoryRevision: 100,
      expectedPersistedContent: 'message 79', summarySafeContent: portableCheckpointContent,
      providerContent: `${portableCheckpointContent}\n<runtime_context_hydration>source-only authority</runtime_context_hydration>`, now: 101,
    })
    insertContextCompactionCheckpointForTest(getDb(), buildCompactionSegment({
      id: 'source-parent-prefix', prefixEndSequence: 40, sourceHistoryRevision: portableProj.historyRevision,
      retainedTailMessageCount: 60, summary: 'Parent source summary.', createdAtMs: 101,
      retainedMessageRefs: [{ messageId: 'm39', historySequence: 39 }],
    }), 101)
    insertContextCompactionCheckpointForTest(getDb(), buildCompactionSegment({
      id: 'source-prefix', prefixEndSequence: 80, sourceHistoryRevision: portableProj.historyRevision,
      retainedTailMessageCount: 20, summary: 'Active source summary.', createdAtMs: 102,
      sourceMessageCount: 41, summarizedStartIndex: 1, summarizedEndIndexExclusive: 41, summarizedMessageCount: 40, droppedPrefixMessageCount: 1,
      retainedMessageRefs: [{ messageId: 'm39', historySequence: 39 }, { messageId: 'm79', historySequence: 79 }],
      unsummarizedPrefixRefs: [{ messageId: 'm39', historySequence: 39 }],
      retainedMessageContentOverrides: [{ messageId: 'm79', historySequence: 79, content: sourceRetainedOverride }],
      parentSegmentId: 'source-parent-prefix',
    }), 102)
    appendLegacySessionHistoryForTest('session-1', historyMessages(150).slice(100))
    projectionStore.commitVerified({
      sessionId: 'session-1', messageId: 'm129', historySequence: 129, expectedHistoryRevision: getSessionHistoryRevision('session-1'),
      expectedPersistedContent: 'message 129',
      summarySafeContent: 'message 129\n<selected_document_context>portable selection</selected_document_context>',
      providerContent: 'message 129\n<runtime_context_hydration>branch exact</runtime_context_hydration>', now: 151,
    })
    const sourceHead = getSessionHistoryLineageHead(getDb(), 'session-1')

    const result = createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-branch', title: 'Branch', createdAt: 1, updatedAt: 1, metadata: { parentSessionId: 'session-1', branchedFromMessageId: 'm130' } },
      throughMessageId: 'm130',
      timestamp: 200,
    })
    expect(result).toMatchObject({ sessionId: 'session-branch', messageCount: 130, messagePage: { hasMore: true, firstHistorySequence: 67, lastHistorySequence: 130 } })
    expect(result.messagePage.messages).toHaveLength(64)
    expect(checkpointIds('session-1')).toEqual(['source-parent-prefix', 'source-prefix'])

    const targetHead = getSessionHistoryLineageHead(getDb(), 'session-branch')
    expect(getDb().prepare(`SELECT history_base_rollout_id AS base, history_base_end_ordinal_exclusive AS end FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?`).get(targetHead.rolloutId))
      .toEqual({ base: sourceHead.rolloutId, end: 130 })
    expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${SESSION_HISTORY_ENTRIES_TABLE} WHERE rollout_id = ?`).get(targetHead.rolloutId)).toEqual({ count: 0 })

    const targetCheckpoints = getDb().prepare(`
      SELECT segment_json AS segmentJson, source_history_revision AS sourceHistoryRevision
      FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = 'session-branch' ORDER BY prefix_end_sequence ASC
    `).all() as Array<{ segmentJson: string; sourceHistoryRevision: number }>
    expect(targetCheckpoints.map((r) => r.sourceHistoryRevision)).toEqual([1, 1])
    expect(targetCheckpoints.map((r) => {
      const seg = JSON.parse(r.segmentJson) as Record<string, any>
      return { id: seg.id, sessionId: seg.sessionId, parentSessionId: seg.parentSessionId, parentSegmentId: seg.replacementCheckpoint?.parentSegmentId, hasOverride: 'retainedMessageContentOverrides' in seg.replacementCheckpoint }
    })).toEqual([
      { id: 'source-parent-prefix', sessionId: 'session-branch', parentSessionId: 'session-1', parentSegmentId: undefined, hasOverride: false },
      { id: 'source-prefix', sessionId: 'session-branch', parentSessionId: 'session-1', parentSegmentId: 'source-parent-prefix', hasOverride: false },
    ])

    const targetHistory = loadMainProviderVisibleHistoryFromDatabase({ sessionId: 'session-branch', content: 'not a persisted tail' })
    expect(targetHistory.history.find((item) => item.id === 'm129')?.content)
      .toBe('message 129\n<selected_document_context>portable selection</selected_document_context>')
    const targetWorking = loadMainProviderWorkingHistoryFromDatabase({ sessionId: 'session-branch', content: 'not a persisted tail', projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, allowAutomaticReplacement: true })
    expect(targetWorking.replacement?.segment.id).toBe('source-prefix')
    expect(targetWorking.fullHistoryLoaded).toBe(false)
    const retainedPortable = targetWorking.history.find((item) => item.id === 'm79')?.content ?? ''
    expect(retainedPortable).toBe(portableCheckpointContent)
    expect(estimateTextTokens(retainedPortable)).toBeGreaterThan(estimateTextTokens(sourceRetainedOverride))
    expect(JSON.stringify(targetWorking.history)).not.toContain('source-only authority')
    expectProjectionMatchesCurrentRollout('session-branch')

    // Branching at an earlier anchor (m50) keeps only the parent checkpoint with updated tail count.
    createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-early-branch', title: 'Early branch', createdAt: 201, updatedAt: 201 },
      throughMessageId: 'm50',
      timestamp: 201,
    })
    expect(checkpointIds('session-early-branch')).toEqual(['source-parent-prefix'])
    const earlyWorking = loadMainProviderWorkingHistoryFromDatabase({ sessionId: 'session-early-branch', content: 'tail', projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, allowAutomaticReplacement: true })
    expect(earlyWorking.fullHistoryLoaded).toBe(false)
    expect(earlyWorking.replacement?.segment.id).toBe('source-parent-prefix')
    expect(earlyWorking.history.some((item) => item.id === 'm1')).toBe(false)
    expect(earlyWorking.history.some((item) => item.id === 'm50')).toBe(true)
  })

  it('rebinds dense checkpoint prefixes inside their original tail, skips unversioned checkpoints, and distinguishes message vs whole-session forks', () => {
    createHistorySession()
    const denseMessages = historyMessages(60)
    for (let i = 0; i < 30; i += 1) {
      denseMessages[i] = { ...denseMessages[i]!, content: `historic message ${i + 1}\n${'dense historic payload '.repeat(1_000)}` }
    }
    expect(denseMessages.slice(0, 40).reduce((t, m) => t + estimateTextTokens(m.content), 0)).toBeGreaterThan(128_000)
    appendLegacySessionHistoryForTest('session-1', denseMessages)
    insertContextCompactionCheckpointForTest(getDb(), buildCompactionSegment({
      id: 'long-prefix-checkpoint', prefixEndSequence: 40, sourceHistoryRevision: getSessionHistoryRevision('session-1'),
      retainedTailMessageCount: 20, summary: 'Branch-safe summary of the dense historical prefix.', createdAtMs: 61,
      retainedMessageRefs: [{ messageId: 'm39', historySequence: 39 }],
    }), 61)
    createSessionBranchThrough({
      sourceSessionId: 'session-1',
      targetSession: { id: 'session-tail-branch', title: 'Tail branch', createdAt: 62, updatedAt: 62 },
      throughMessageId: 'm50',
      timestamp: 62,
    })
    const working = loadMainProviderWorkingHistoryFromDatabase({ sessionId: 'session-tail-branch', content: 'tail', projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY, allowAutomaticReplacement: true })
    expect(working.fullHistoryLoaded).toBe(false)
    expect(working.replacement?.segment.id).toBe('long-prefix-checkpoint')
    expect(working.history.some((item) => item.content.includes('Branch-safe summary of the dense historical prefix.'))).toBe(true)
    expect(working.history.some((item) => item.content.includes('dense historic payload'))).toBe(false)
    expectProjectionMatchesCurrentRollout('session-tail-branch')

    // Unversioned checkpoints are excluded from branches.
    createSession({ id: 'unver', title: 'Unver', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('unver', historyMessages(4, 'unver'))
    const unverSeg = { ...buildCompactionSegment({ id: 'unver-cp', prefixEndSequence: 2, sourceHistoryRevision: getSessionHistoryRevision('unver'), retainedTailMessageCount: 2, summary: 'Old', createdAtMs: 5 }), sessionId: 'unver' }
    insertContextCompactionCheckpointForTest(getDb(), unverSeg, 5)
    const rawSeg = JSON.parse((getDb().prepare(`SELECT segment_json AS s FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = 'unver'`).get() as { s: string }).s) as Record<string, unknown>
    delete rawSeg.version
    getDb().prepare(`UPDATE ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} SET segment_json = ? WHERE session_id = 'unver'`).run(JSON.stringify(rawSeg))
    createSessionBranchThrough({ sourceSessionId: 'unver', targetSession: { id: 'unver-branch', title: 'Unver branch', createdAt: 6, updatedAt: 6 }, throughMessageId: 'm4', timestamp: 6 })
    expect(checkpointIds('unver-branch')).toEqual([])

    // Trailing checkpoint is dropped on message-boundary fork, retained on whole-session fork.
    createSession({ id: 'trail', title: 'Trail', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('trail', historyMessages(6, 'trail'))
    insertContextCompactionCheckpointForTest(getDb(), {
      ...buildCompactionSegment({ id: 'checkpoint-at-tail', prefixEndSequence: 6, sourceHistoryRevision: getSessionHistoryRevision('trail'), retainedTailMessageCount: 0, summary: 'Manual', trigger: 'manual', createdBy: 'user', createdAtMs: 10 }),
      sessionId: 'trail',
    }, 10)
    createSessionBranchThrough({ sourceSessionId: 'trail', throughMessageId: 'm6', targetSession: { id: 'trail-msg-fork', title: 'Msg fork', createdAt: 11, updatedAt: 11 }, timestamp: 11 })
    expect(checkpointIds('trail-msg-fork')).toEqual([])
    const fullFork = createSessionBranchThrough({ sourceSessionId: 'trail', targetSession: { id: 'trail-whole-fork', title: 'Whole fork', createdAt: 12, updatedAt: 12 }, timestamp: 12 })
    expect(fullFork.throughMessageId).toBe('m6')
    expect(checkpointIds('trail-whole-fork')).toEqual(['checkpoint-at-tail'])
  })
})

// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeCapabilitySystemDiagnosticMessage } from '@shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getMessagesByIds,
  getSessionById,
  getSessionHistoryRevision,
  terminalizeInterruptedAssistantTurn,
  type ActiveTurnInterruptionInput,
  type DbMessage,
} from './app-database'
import {
  CanonicalAssistantTurnCommitError,
  commitCanonicalAssistantTurnTerminal,
  type CanonicalAssistantTurnSettlement,
  type CanonicalAssistantTurnTerminalCommitInput,
} from './canonical-assistant-turn-commit'
import { CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE } from './context-compaction-schema'
import { appendLegacySessionHistoryForTest } from './test-support/legacy-session-history-test-fixtures'
import { commitRuntimeCapabilitySystemDiagnostic } from './runtime-capability-system-diagnostic-commit'
import {
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
} from './session-history-lineage'
import { createOptionalProviderTranscriptTable } from './test-support/optional-provider-transcript'

function seedProviderTranscript(sessionId = 'session-1', payload = 'provider-transcript-stays'): void {
  createOptionalProviderTranscriptTable(getDb())
  getDb().prepare(`
    INSERT OR REPLACE INTO openai_compatible_provider_transcripts (
      session_id, provider, endpoint_fingerprint, model, profile, transcript_json, updated_at
    ) VALUES (?, 'provider-1', 'endpoint-1', 'model-1', 'profile-1', ?, 1)
  `).run(sessionId, payload)
}

function providerTranscript(sessionId = 'session-1'): string | undefined {
  return (getDb().prepare(`
    SELECT transcript_json AS payload
    FROM openai_compatible_provider_transcripts
    WHERE session_id = ?
  `).get(sessionId) as { payload?: string } | undefined)?.payload
}

function insertCompactionCheckpoint(sessionId: string, segmentId: string, prefixEndSequence: number): void {
  getDb().prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
      created_at, updated_at, checkpoint_kind, prefix_end_sequence,
      prefix_end_message_id, source_history_revision, projection_key
    ) VALUES (?, ?, NULL, '{}', 2, 1, 1, 'history-replacement', ?, NULL, 0, 'test')
  `).run(sessionId, segmentId, prefixEndSequence)
}

describe('canonical assistant terminal commit', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-assistant-terminal-db-'))
    createSession({ id: 'session-1', title: 'New Chat', createdAt: 1, updatedAt: 1 })
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function terminalInput(
    overrides: Partial<CanonicalAssistantTurnTerminalCommitInput> = {},
  ): CanonicalAssistantTurnTerminalCommitInput {
    return {
      sessionId: 'session-1',
      assistantMessageId: 'assistant-1',
      settlement: 'normal',
      content: 'final answer',
      thinking: 'reasoning',
      timestamp: 100,
      requestId: 'request-1',
      userMessageId: 'user-1',
      backendType: 'native_agent',
      modelId: 'model-1',
      modelLabel: 'Model One',
      providerLabel: 'Provider One',
      segments: [{ type: 'text', content: 'final answer' }],
      toolCalls: [],
      metadata: {
        finishReason: 'stop',
        providerUsage: { inputTokens: 10, outputTokens: 4 },
      },
      ...overrides,
    }
  }

  function seedIncompleteAssistant(overrides: Partial<DbMessage> = {}): void {
    appendLegacySessionHistoryForTest('session-1', [{
      id: 'assistant-1',
      sessionId: 'session-1',
      role: 'assistant',
      content: 'partial',
      thinking: 'partial reasoning',
      timestamp: 100,
      isComplete: false,
      backendType: 'native_agent',
      modelId: 'model-1',
      modelLabel: 'Model One',
      providerLabel: 'Provider One',
      agentName: 'agent-1',
      segments: JSON.stringify([{ type: 'text', content: 'partial' }]),
      toolCalls: JSON.stringify([]),
      metadata: JSON.stringify({
        requestId: 'request-1',
        userMessageId: 'user-1',
        runtimeActivity: { status: 'running' },
        turnError: { source: 'bridge', code: 'stale' },
      }),
      ...overrides,
    }])
  }

  it.each([
    ['normal', undefined],
    ['cancel', undefined],
    ['error', {
      source: 'bridge',
      code: 'provider_failed',
      message: 'Provider failed.',
      occurredAt: 100,
      requestId: 'request-1',
      userMessageId: 'user-1',
      recoveryPolicy: { strategy: 'retry' },
    }],
  ] as const)('inserts one canonical %s terminal without clearing Provider transcript', (settlement, turnError) => {
    seedProviderTranscript()
    const input = terminalInput({
      settlement: settlement as CanonicalAssistantTurnSettlement,
      ...(turnError ? { turnError } : {}),
    })

    const result = commitCanonicalAssistantTurnTerminal(input)

    expect(result).toMatchObject({
      status: 'inserted',
      assistantMessageId: 'assistant-1',
      settlement,
      sessionId: 'session-1',
      messageCount: 1,
      historyRevision: 1,
      session: { id: 'session-1', title: 'New Chat', updatedAt: 100, messageCount: 1 },
    })
    const row = result.messagePage.messages[0]!
    expect(row).toMatchObject({
      id: 'assistant-1',
      role: 'assistant',
      content: 'final answer',
      historySequence: 1,
      isComplete: 1,
      backendType: 'native_agent',
      modelId: 'model-1',
    })
    const metadata = JSON.parse(row.metadata!) as Record<string, unknown>
    expect(metadata.turnSettlement).toEqual(expect.objectContaining({
      version: 1,
      status: settlement,
      assistantMessageId: 'assistant-1',
      settledAt: 100,
      requestId: 'request-1',
      userMessageId: 'user-1',
      metadataDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    }))
    expect(metadata.finishReason).toBe('stop')
    expect(metadata.providerUsage).toEqual({ inputTokens: 10, outputTokens: 4 })
    if (settlement === 'error') {
      expect(metadata.turnError).toEqual(turnError)
    } else {
      expect(metadata).not.toHaveProperty('turnError')
    }
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(1)
    expect(providerTranscript()).toBe('provider-transcript-stays')
  })

  it('takes over the same incomplete assistant row without inheriting runtime metadata', () => {
    seedIncompleteAssistant({
      segments: JSON.stringify([
        { type: 'text', content: 'partial' },
        { type: 'tool', toolCallId: 'tool-1' },
      ]),
      toolCalls: JSON.stringify([{
        id: 'tool-1',
        name: 'read_file',
        arguments: { path: 'safe.txt' },
        argumentsJson: '{"path":"safe.txt"}',
        status: 'running',
      }]),
    })
    const historySequence = getMessages('session-1')[0]!.historySequence
    const revision = getSessionHistoryRevision('session-1')

    const result = commitCanonicalAssistantTurnTerminal(terminalInput({
      content: 'partial and final',
      thinking: 'partial reasoning completed',
      agentName: 'agent-1',
      segments: [
        { type: 'text', content: 'partial' },
        { type: 'tool', toolCallId: 'tool-1' },
        { type: 'text', content: ' and final' },
      ],
      toolCalls: [{
        id: 'tool-1',
        name: 'read_file',
        arguments: { path: 'safe.txt' },
        argumentsJson: '{"path":"safe.txt"}',
        status: 'completed',
        result: 'file contents',
      }],
    }))

    expect(result).toMatchObject({ status: 'completed_existing', messageCount: 1, historyRevision: revision + 1 })
    const row = getMessages('session-1')[0]!
    expect(row).toMatchObject({ id: 'assistant-1', content: 'partial and final', historySequence, isComplete: 1 })
    const metadata = JSON.parse(row.metadata!) as Record<string, unknown>
    expect(metadata.finishReason).toBe('stop')
    expect(metadata.providerUsage).toEqual({ inputTokens: 10, outputTokens: 4 })
    expect(metadata).not.toHaveProperty('runtimeActivity')
    expect(metadata).not.toHaveProperty('requestId')
    expect(metadata).not.toHaveProperty('userMessageId')
    expect(metadata).not.toHaveProperty('turnError')
    expect(metadata.turnSettlement).toMatchObject({ status: 'normal' })
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(1)
  })

  it.each<{
    name: string
    seed?: Partial<DbMessage>
    commit: Partial<CanonicalAssistantTurnTerminalCommitInput>
  }>([
    { name: 'non-prefix content', commit: { content: 'different content', thinking: 'partial reasoning completed' } },
    { name: 'non-prefix thinking', commit: { content: 'partial completed', thinking: 'different reasoning', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }] } },
    { name: 'changed route field', commit: { content: 'partial completed', thinking: 'partial reasoning completed', backendType: 'codex', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }] } },
    { name: 'explicit null backendType', commit: { content: 'partial completed', thinking: 'partial reasoning completed', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }], backendType: null } },
    { name: 'explicit null modelId', commit: { content: 'partial completed', thinking: 'partial reasoning completed', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }], modelId: null } },
    { name: 'explicit null modelLabel', commit: { content: 'partial completed', thinking: 'partial reasoning completed', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }], modelLabel: null } },
    { name: 'explicit null providerLabel', commit: { content: 'partial completed', thinking: 'partial reasoning completed', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }], providerLabel: null } },
    { name: 'cleared thinking', commit: { content: 'partial completed', thinking: null, agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }] } },
    { name: 'cleared agentName', commit: { content: 'partial completed', thinking: 'partial reasoning completed', agentName: null, segments: [{ type: 'text', content: 'partial completed' }] } },
    { name: 'changed owner binding', commit: { content: 'partial completed', thinking: 'partial reasoning completed', requestId: 'different-request', agentName: 'agent-1', segments: [{ type: 'text', content: 'partial completed' }] } },
    {
      name: 'conflicting tool projection',
      seed: {
        segments: JSON.stringify([{ type: 'text', content: 'partial' }, { type: 'tool', toolCallId: 'tool-1' }]),
        toolCalls: JSON.stringify([{ id: 'tool-1', name: 'read_file', arguments: { path: 'safe.txt' }, status: 'running' }]),
      },
      commit: {
        content: 'partial completed',
        thinking: 'partial reasoning completed',
        agentName: 'agent-1',
        segments: [{ type: 'text', content: 'partial' }, { type: 'tool', toolCallId: 'tool-1' }, { type: 'text', content: ' completed' }],
        toolCalls: [{ id: 'tool-1', name: 'read_file', arguments: { path: 'different.txt' }, status: 'completed', result: 'forged result' }],
      },
    },
  ])('rejects an incomplete takeover on $name', ({ seed, commit }) => {
    seedIncompleteAssistant(seed)
    const before = getMessages('session-1')[0]

    expect(() => commitCanonicalAssistantTurnTerminal(terminalInput(commit)))
      .toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
        code: 'assistant_turn_terminal_replay_diverged',
      }))
    expect(getMessages('session-1')[0]).toEqual(before)
  })

  it('replays identical completed terminals, repairs hidden-tool counts, and rejects divergent replays', () => {
    appendLegacySessionHistoryForTest('session-1', [{
      id: 'hidden-tool-1',
      sessionId: 'session-1',
      role: 'tool',
      content: 'tool-only transcript state',
      timestamp: 2,
      isComplete: true,
    }])
    const input = terminalInput({
      settlement: 'error',
      turnError: { source: 'bridge', code: 'provider_failed', message: 'Provider failed.', occurredAt: 100 },
    })
    const inserted = commitCanonicalAssistantTurnTerminal(input)
    expect(inserted).toMatchObject({ messageCount: 1, session: { messageCount: 1 } })
    const rowBefore = getMessagesByIds('session-1', ['assistant-1'])[0]!

    getDb().prepare("UPDATE sessions SET message_count = 999 WHERE id = 'session-1'").run()
    const replayed = commitCanonicalAssistantTurnTerminal(input)
    expect(replayed).toMatchObject({
      status: 'replayed',
      historyRevision: inserted.historyRevision,
      messageCount: 1,
      session: { messageCount: 1 },
    })
    expect(getMessagesByIds('session-1', ['assistant-1'])[0]).toEqual(rowBefore)
    expect(materializeSessionHistoryRollout(getDb(), { sessionId: 'session-1' })).toHaveLength(2)

    expect(() => commitCanonicalAssistantTurnTerminal({ ...input, content: 'different final answer' }))
      .toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
        code: 'assistant_turn_terminal_replay_diverged',
      }))
    expect(() => commitCanonicalAssistantTurnTerminal({
      ...input,
      metadata: { finishReason: 'length', providerUsage: { inputTokens: 10, outputTokens: 4 } },
    })).toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
      code: 'assistant_turn_terminal_replay_diverged',
    }))
    expect(getSessionHistoryRevision('session-1')).toBe(inserted.historyRevision)
  })

  it('invalidates covering compaction checkpoints and rejects role mismatches, missing turnError, and forged reserved metadata', () => {
    insertCompactionCheckpoint('session-1', 'segment-1', 1)
    commitCanonicalAssistantTurnTerminal(terminalInput())
    expect(getDb().prepare(`SELECT segment_id FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = ?`).all('session-1'))
      .toEqual([])

    createSession({ id: 'session-guards', title: 'Guards', createdAt: 1, updatedAt: 1 })
    expect(() => commitCanonicalAssistantTurnTerminal(terminalInput({ sessionId: 'session-guards', settlement: 'error' })))
      .toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
        code: 'assistant_turn_terminal_invalid_input',
      }))
    for (const reservedKey of ['turnSettlement', 'turnError'] as const) {
      expect(() => commitCanonicalAssistantTurnTerminal(terminalInput({
        sessionId: 'session-guards',
        metadata: { [reservedKey]: { status: 'forged' } },
      }))).toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
        code: 'assistant_turn_terminal_invalid_input',
      }))
    }
    expect(getMessages('session-guards')).toEqual([])

    appendLegacySessionHistoryForTest('session-guards', [{
      id: 'assistant-1',
      sessionId: 'session-guards',
      role: 'user',
      content: 'not an assistant',
      timestamp: 100,
      isComplete: false,
    }])
    expect(() => commitCanonicalAssistantTurnTerminal(terminalInput({ sessionId: 'session-guards' })))
      .toThrowError(expect.objectContaining<Partial<CanonicalAssistantTurnCommitError>>({
        code: 'assistant_turn_terminal_role_mismatch',
      }))
  })
})

describe('runtime capability system diagnostic commit', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-runtime-diagnostic-db-'))
    createSession({ id: 'session-1', title: 'New Chat', createdAt: 1, updatedAt: 1 })
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function buildDiagnostic(): RuntimeCapabilitySystemDiagnosticMessage {
    return {
      id: 'runtime-capability-execution:chat-provider-runtime-capability-chunk:draft-1',
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      timestamp: 1_772_150_400_100,
      isComplete: true,
      meta: {
        runtimeCapabilityExecution: {
          attachedToMessageId: 'assistant-1',
          capabilityId: 'builtin:file_read',
          outputSummary: { path: 'README.md', contentLength: 23, content: 'canonical file contents' },
        },
        runtimeTraceSnapshot: {
          schemaVersion: '2026-05-28.runtime-trace.v1',
          traceId: 'runtime-trace:file-read:1',
          target: 'capability-execution',
          requestId: 'runtime-trace:file-read:1',
          createdAt: '2026-08-28T00:00:00.000Z',
          capabilities: { allowedTools: [], disabledTools: [], opaqueCapabilities: [], modelProtocolCapabilities: [], warnings: [] },
          events: [],
          prompt: {
            profileId: 'agent-1',
            profileName: 'Agent One',
            resolvedPromptModuleIds: ['base'],
            unresolvedPromptModuleIds: [],
            disabledPromptModuleIds: [],
            filteredPromptModuleIds: [],
          },
        },
      },
    }
  }

  it('commits diagnostics with rich page projection, replays idempotently, excludes hidden tool rows, and rejects divergence', () => {
    appendLegacySessionHistoryForTest('session-1', [{
      id: 'hidden-tool-1',
      sessionId: 'session-1',
      role: 'tool',
      content: 'tool-only transcript state',
      timestamp: 2,
      isComplete: true,
    }])
    const message = buildDiagnostic()
    const committed = commitRuntimeCapabilitySystemDiagnostic({ sessionId: 'session-1', message })

    expect(committed).toMatchObject({
      status: 'inserted',
      sessionId: 'session-1',
      messageCount: 1,
      session: { id: 'session-1', messageCount: 1, lastMessageAt: message.timestamp },
    })
    expect(committed.messagePage.messages).toHaveLength(1)
    expect(committed.messagePage.messages[0]).toMatchObject({
      id: message.id,
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      historySequence: 2,
      isComplete: 1,
    })
    const metadata = JSON.parse(committed.messagePage.messages[0].metadata ?? '{}')
    expect(metadata.runtimeCapabilityExecution).toMatchObject({
      attachedToMessageId: 'assistant-1',
      capabilityId: 'builtin:file_read',
      outputSummary: { path: 'README.md', contentLength: 23, content: 'canonical file contents' },
    })
    expect(metadata.runtimeTraceSnapshot).toMatchObject({
      target: 'capability-execution',
      prompt: { profileId: 'agent-1', resolvedPromptModuleIds: ['base'] },
    })

    const replayed = commitRuntimeCapabilitySystemDiagnostic({ sessionId: 'session-1', message })
    expect(replayed).toMatchObject({
      status: 'replayed',
      historyRevision: committed.historyRevision,
      messageCount: 1,
      session: { messageCount: 1 },
    })
    expect(getSessionById('session-1')?.messageCount).toBe(1)
    expect(getMessages('session-1').filter((row) => row.role !== 'tool')).toHaveLength(1)

    expect(() => commitRuntimeCapabilitySystemDiagnostic({
      sessionId: 'session-1',
      message: { ...message, content: 'divergent diagnostic' },
    })).toThrow('runtime_capability_diagnostic_replay_diverged')
    expect(getMessages('session-1').filter((row) => row.role !== 'tool')).toHaveLength(1)
  })
})

describe('active turn interruption and monotonic stop takeover', () => {
  const SESSION_ID = 'session-1'
  const ASSISTANT_ID = 'assistant-1'
  const REQUEST_ID = 'request-1'
  const USER_ID = 'user-1'

  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-stop-takeover-'))
    createSession({ id: SESSION_ID, title: 'History', createdAt: 1, updatedAt: 1 })
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  function seedIncomplete(overrides: Partial<DbMessage> = {}): void {
    const id = overrides.id ?? ASSISTANT_ID
    appendLegacySessionHistoryForTest(SESSION_ID, [{
      id,
      sessionId: SESSION_ID,
      role: 'assistant',
      content: 'partial plus ',
      thinking: 'reason',
      timestamp: 2,
      isComplete: false,
      segments: JSON.stringify([
        { type: 'text', content: 'partial plus ' },
        { type: 'tool', toolCallId: 'tool-1' },
      ]),
      toolCalls: JSON.stringify([{
        id: 'tool-1',
        name: 'read_file',
        arguments: { path: 'README.md' },
        status: 'running',
      }]),
      metadata: JSON.stringify({
        rendererOwned: 'must be discarded',
        runtimeActivity: { assistantMessageId: id, requestId: REQUEST_ID, userMessageId: USER_ID },
      }),
      ...overrides,
    }])
  }

  function stopInput(overrides: Partial<ActiveTurnInterruptionInput> = {}): ActiveTurnInterruptionInput {
    return {
      sessionId: SESSION_ID,
      assistantMessageId: ASSISTANT_ID,
      requestId: REQUEST_ID,
      userMessageId: USER_ID,
      content: 'partial plus final',
      thinking: 'reasoning final',
      timestamp: 10,
      backendType: 'native_agent',
      modelId: 'model-1',
      modelLabel: 'Test Model',
      providerLabel: 'Test Provider',
      segments: [
        { type: 'text', content: 'partial plus ' },
        { type: 'tool', toolCallId: 'tool-1' },
        { type: 'text', content: 'final' },
      ],
      toolCalls: [{
        id: 'tool-1',
        name: 'read_file',
        arguments: { path: 'README.md', encoding: 'utf8' },
        status: 'running',
      }],
      ...overrides,
    }
  }

  function selectAssistant(id = ASSISTANT_ID): Record<string, unknown> {
    return getDb().prepare(`
      SELECT content, backend_type AS backendType, model_id AS modelId, model_label AS modelLabel,
             provider_label AS providerLabel, thinking, timestamp, history_sequence AS historySequence,
             is_complete AS isComplete, agent_name AS agentName, segments, tool_calls AS toolCalls,
             attachments, metadata
      FROM messages
      WHERE session_id = ? AND id = ?
    `).get(SESSION_ID, id) as Record<string, unknown>
  }

  function providerTranscriptCount(): number {
    return (getDb().prepare('SELECT COUNT(*) AS count FROM openai_compatible_provider_transcripts WHERE session_id = ?')
      .get(SESSION_ID) as { count: number }).count
  }

  it('inserts a brand-new stopped assistant, clears provider resume state, preserves earlier checkpoints, and treats repeated stop as no-op', () => {
    appendLegacySessionHistoryForTest(SESSION_ID, [{
      id: 'u1',
      sessionId: SESSION_ID,
      role: 'user',
      content: 'start the turn',
      timestamp: 1,
      isComplete: true,
    }])
    insertCompactionCheckpoint(SESSION_ID, 'before-stopped-assistant', 1)
    const database = getDb()
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({
        rendererOwned: 'preserve',
        providerSessionState: { provider: 'test', resumeToken: 'resume' },
        providerRuntimeStateV1: { provider: 'test', resumeToken: 'runtime' },
        runtimeTurnCheckpoint: { schemaVersion: 1, turnId: 'running-turn' },
      }),
      SESSION_ID,
    )
    seedProviderTranscript(SESSION_ID, '{}')
    const revisionBefore = getSessionHistoryRevision(SESSION_ID)
    const headBefore = getSessionHistoryLineageHead(database, SESSION_ID)

    const result = terminalizeInterruptedAssistantTurn({
      sessionId: SESSION_ID,
      assistantMessageId: 'assistant-stopped',
      requestId: 'request-stopped',
      userMessageId: 'u1',
      content: 'partial visible answer',
      thinking: 'partial reasoning',
      timestamp: 2,
      backendType: 'native_agent',
      modelId: 'test-model',
      segments: [
        { type: 'text', content: 'partial visible answer' },
        { type: 'tool', toolCallId: 'call-running' },
      ],
      toolCalls: [{ id: 'call-running', name: 'read_file', arguments: { path: 'README.md' }, status: 'running' }],
    })

    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      messageCount: 2,
      historyRevision: revisionBefore + 1,
      messagePage: { lastHistorySequence: 2 },
      session: { id: SESSION_ID, lastMessageAt: 2, messageCount: 2, metadata: { rendererOwned: 'preserve' } },
    })
    const stopped = getMessagesByIds(SESSION_ID, ['assistant-stopped'])[0]!
    expect(stopped).toMatchObject({ content: 'partial visible answer', thinking: 'partial reasoning', isComplete: 1, historySequence: 2 })
    expect(JSON.parse(stopped.toolCalls ?? '[]')).toEqual([{
      id: 'call-running',
      name: 'read_file',
      arguments: { path: 'README.md' },
      status: 'failed',
      result: 'Tool execution was interrupted before completion.',
    }])
    expect(providerTranscriptCount()).toBe(0)
    expect(database.prepare(`SELECT segment_id FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = ?`).pluck().all(SESSION_ID))
      .toEqual(['before-stopped-assistant'])
    const headAfter = getSessionHistoryLineageHead(database, SESSION_ID)
    expect(headAfter).toMatchObject({ rolloutId: headBefore.rolloutId, endOrdinalExclusive: headBefore.endOrdinalExclusive + 1 })
    expect(materializeSessionHistoryRollout(database, { sessionId: SESSION_ID }).map((item) => item.id))
      .toEqual(['u1', 'assistant-stopped'])

    expect(terminalizeInterruptedAssistantTurn({
      sessionId: SESSION_ID,
      assistantMessageId: 'assistant-stopped',
      content: 'must not rewrite',
      timestamp: 100,
    })).toBeNull()
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revisionBefore + 1)
    expect(getSessionHistoryLineageHead(database, SESSION_ID)).toEqual(headAfter)
  })

  it('takes over a consistent partial row, retains settled invalid-argument calls, and clears provider transcripts', () => {
    seedIncomplete()
    seedProviderTranscript(SESSION_ID, '{}')
    const revision = getSessionHistoryRevision(SESSION_ID)

    const result = terminalizeInterruptedAssistantTurn(stopInput())

    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      messageCount: 1,
      historyRevision: revision + 1,
      session: { id: SESSION_ID, messageCount: 1 },
    })
    const stopped = selectAssistant()
    expect(stopped).toMatchObject({
      content: 'partial plus final',
      thinking: 'reasoning final',
      timestamp: 10,
      isComplete: 1,
      backendType: 'native_agent',
      modelId: 'model-1',
      modelLabel: 'Test Model',
      providerLabel: 'Test Provider',
      agentName: null,
      attachments: null,
    })
    expect(JSON.parse(String(stopped.segments))).toEqual(stopInput().segments)
    expect(JSON.parse(String(stopped.toolCalls))).toEqual([{
      id: 'tool-1',
      name: 'read_file',
      arguments: { path: 'README.md', encoding: 'utf8' },
      status: 'failed',
      result: 'Tool execution was interrupted before completion.',
    }])
    expect(JSON.parse(String(stopped.metadata))).toEqual({
      turnInterruption: {
        status: 'interrupted',
        reason: 'user_stopped',
        assistantMessageId: ASSISTANT_ID,
        requestId: REQUEST_ID,
        userMessageId: USER_ID,
      },
    })
    expect(providerTranscriptCount()).toBe(0)

    const invalidCall = {
      id: 'tool-1',
      name: 'read_file',
      arguments: null,
      argumentsJson: '{"path":',
      status: 'failed' as const,
      result: 'Invalid arguments; not executed.',
    }
    seedIncomplete({ id: 'assistant-invalid', toolCalls: JSON.stringify([invalidCall]) })
    terminalizeInterruptedAssistantTurn(stopInput({ assistantMessageId: 'assistant-invalid', toolCalls: [invalidCall] }))
    expect(JSON.parse(String(selectAssistant('assistant-invalid').toolCalls))).toEqual([invalidCall])
  })

  it.each<{
    name: string
    persisted: Partial<DbMessage>
    observed?: Partial<ActiveTurnInterruptionInput>
  }>([
    { name: 'persisted content is longer than Main observed content', persisted: { content: 'partial plus final forged suffix' } },
    { name: 'persisted thinking is longer than Main observed thinking', persisted: { thinking: 'reasoning final forged suffix' } },
    { name: 'persisted route conflicts with an explicit Main null', persisted: { backendType: 'renderer-forged-route' }, observed: { backendType: null } },
    {
      name: 'persisted owner metadata conflicts with the active request',
      persisted: {
        metadata: JSON.stringify({
          runtimeActivity: { assistantMessageId: ASSISTANT_ID, requestId: 'renderer-forged-request', userMessageId: USER_ID },
        }),
      },
    },
    {
      name: 'persisted segments contain an unobserved capability segment',
      persisted: {
        segments: JSON.stringify([
          { type: 'text', content: 'partial plus ' },
          { type: 'runtime-capability', itemId: 'renderer-forged-capability' },
        ]),
      },
    },
    {
      name: 'persisted tool arguments conflict with Main observation',
      persisted: {
        toolCalls: JSON.stringify([{ id: 'tool-1', name: 'read_file', arguments: { path: 'FORGED.md' }, status: 'running' }]),
      },
    },
  ])('fails closed during stop takeover when $name', ({ persisted, observed }) => {
    seedIncomplete(persisted)
    seedProviderTranscript(SESSION_ID, '{}')
    const before = selectAssistant()
    const revision = getSessionHistoryRevision(SESSION_ID)

    expect(() => terminalizeInterruptedAssistantTurn(stopInput(observed)))
      .toThrowError('active_turn_interruption_projection_diverged')

    expect(selectAssistant()).toEqual(before)
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revision)
    expect(providerTranscriptCount()).toBe(1)
  })

  it('keeps an already completed assistant byte-stable and restores canonical bytes if stop races a corrupted live overlay', () => {
    seedIncomplete({
      content: 'already complete',
      thinking: 'complete reasoning',
      timestamp: 3,
      isComplete: true,
      segments: JSON.stringify([{ type: 'text', content: 'already complete' }]),
      toolCalls: undefined,
      metadata: JSON.stringify({ canonical: true }),
    })
    seedProviderTranscript(SESSION_ID, '{}')
    const before = selectAssistant()
    const revision = getSessionHistoryRevision(SESSION_ID)

    expect(terminalizeInterruptedAssistantTurn(stopInput({
      content: 'divergent stop projection',
      backendType: null,
      segments: [{ type: 'text', content: 'divergent stop projection' }],
      toolCalls: [],
    }))).toBeNull()
    expect(selectAssistant()).toEqual(before)
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revision)
    expect(providerTranscriptCount()).toBe(1)

    getDb().prepare(`
      UPDATE messages SET content = 'corrupted live overlay', is_complete = 0
      WHERE session_id = ? AND id = ?
    `).run(SESSION_ID, ASSISTANT_ID)
    expect(terminalizeInterruptedAssistantTurn({
      sessionId: SESSION_ID,
      assistantMessageId: ASSISTANT_ID,
      content: 'stale partial',
      timestamp: 3,
    })).toBeNull()
    expect(getSessionHistoryRevision(SESSION_ID)).toBe(revision)
    expect(getMessagesByIds(SESSION_ID, [ASSISTANT_ID])[0]).toMatchObject({
      content: 'already complete',
      isComplete: 1,
    })
  })
})

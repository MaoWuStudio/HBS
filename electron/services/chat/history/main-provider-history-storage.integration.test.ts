// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { HarnessContextCheckpoint, HarnessMessage } from '@hongbaoshu/harness-core'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { estimateProviderVisibleContext } from '@shared/runtime/context/providerVisibleContextAccounting'
import {
  resolveProviderVisibleCheckpointProjection,
  resolveProviderVisibleContextAnchor,
} from '@shared/runtime/context/providerVisibleContextAnchor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getSessionHistoryRevision,
} from '../../persistence/database/app-database'
import { commitCanonicalAssistantTurnTerminal } from '../../persistence/database/canonical-assistant-turn-commit'
import { admitCanonicalUserTurn } from '../../persistence/database/canonical-user-turn-admission'
import { createHbsHarnessCoreAssistantMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import {
  getMainProviderUserContentProjectionStore,
  resetMainProviderUserContentProjectionStoreForTest,
} from '../../persistence/database/main-provider-user-content-projection'
import {
  resolveChatDispatchContextBudget,
  resolveChatDispatchInitialInputTokenEstimate,
  resolveChatDispatchProviderUsageBaseline,
} from '../dispatch/chat-dispatch-context-budget'
import {
  clearChatDispatchProviderPayloadSignature,
  observeChatDispatchProviderPayloadSignature,
} from '../dispatch/chat-dispatch-provider-payload-signature'
import {
  clearMainProviderWorkingHistoryCache,
  loadMainProviderVisibleHistoryFromDatabase,
  loadMainProviderWorkingHistoryFromDatabase,
} from './main-provider-history'
import {
  normalizeProviderHistorySegments,
  normalizeProviderHistoryToolCalls,
} from './provider-history-normalizer'

describe('Main Provider accounting reads durable Core checkpoints', () => {
  const testArtifactsRoot = path.resolve('.tmp/test-artifacts')
  const sessionId = 'core-accounting-history'
  const identity = {
    provider: 'deepseek',
    backendType: 'native_agent',
    productRoute: 'deepseek',
    endpointFingerprint: 'ep_0000000000000001',
    model: 'deepseek-v4-pro',
    modelVersion: 'deepseek-v4-pro',
  }
  const contextWindowCapability: ContextWindowCapability = {
    status: 'known',
    tokens: 128_000,
    autoCompactTriggerTokens: 115_200,
    source: 'provider_metadata',
    identity,
  }

  function message(
    id: string,
    role: HarnessMessage['role'],
    createdAt: number,
    observedAt?: number,
  ): HarnessMessage {
    return {
      id,
      role,
      content: [{ type: 'text', text: `Original text for ${id}.` }],
      createdAt,
      ...(role === 'assistant' ? {
        metadata: createHbsHarnessCoreAssistantMetadata({
          modelId: identity.model,
          backendType: identity.backendType,
          providerMessageMetadata: {
            contextAccounting: {
              source: 'chat_handler',
              stage: 'usage',
              requestId: `request-${id}`,
              provider: identity.provider,
              model: identity.model,
              backendType: identity.backendType,
              contextWindowIdentity: identity,
              anchorTokens: 100_000,
              assistantDeltaCoverage: 'whole_message',
              ...(observedAt === undefined ? {} : { observedAt }),
            },
          },
        }),
      } : {}),
    }
  }

  function checkpoint(
    messages: readonly HarnessMessage[],
    sourceMessageCount: number,
    createdAt = 20,
  ): HarnessContextCheckpoint {
    return {
      id: `checkpoint-${createdAt}`,
      createdAt,
      sourceMessageCount,
      sourceMessageIds: messages.slice(0, sourceMessageCount).map((item) => item.id),
      summary: [{ type: 'text', text: `Continuation summary ${createdAt}.` }],
      estimatedTokensBefore: 100_000,
      estimatedTokensAfter: 7_000,
      metadata: {
        contextCompactionMode: sourceMessageCount === messages.length ? 'manual' : 'automatic',
      },
    }
  }

  async function persist(observedAt: number | undefined, manual = false): Promise<HbsHarnessStorage> {
    const messages = [
      message('user-1', 'user', 10),
      {
        ...message('assistant-1', 'assistant', 11, 11),
        toolCalls: [{ id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' }],
      },
      {
        ...message('tool-1', 'tool', 12),
        toolResult: { callId: 'call-1', toolName: 'lookup', status: 'completed' as const, isError: false },
      },
      message('user-2', 'user', 14),
      message('assistant-2', 'assistant', 25, observedAt),
    ]
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save({
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 10,
      updatedAt: 40,
      modelId: identity.model,
      messages,
      turns: [{
        id: 'turn-1',
        status: 'completed',
        startedAt: 10,
        completedAt: 12,
        inputMessageId: 'user-1',
        outputMessageIds: ['assistant-1', 'tool-1'],
      }, {
        id: 'turn-2',
        status: 'completed',
        startedAt: 14,
        completedAt: 25,
        inputMessageId: 'user-2',
        assistantMessageId: 'assistant-2',
        outputMessageIds: ['assistant-2'],
      }],
      contextCheckpoints: manual
        ? [checkpoint(messages, messages.length, 30), checkpoint(messages, messages.length, 40)]
        : [checkpoint(messages, 3)],
    }, null)
    return storage
  }

  const loadHistory = () => loadMainProviderWorkingHistoryFromDatabase({
    sessionId,
    backendType: identity.backendType,
    content: 'Continue the task.',
    pendingCurrentUser: true,
    projectionKey: 'core-owns-compaction',
    allowAutomaticReplacement: true,
    consumePersistedReplacement: false,
  })

  const budgetInput = (result: ReturnType<typeof loadHistory>) => ({
    historyMessages: result.history,
    accountingMessages: result.accountingMessages,
    systemPrompt: '',
    systemPromptTokenEstimate: 0,
    liveToolsSchemaTokenEstimate: 0,
    contextWindowCapability,
    params: { model: identity.model, backendType: identity.backendType, apiProvider: identity.provider },
  })

  beforeEach(() => {
    fs.mkdirSync(testArtifactsRoot, { recursive: true })
    storageRoot.value = fs.mkdtempSync(path.join(testArtifactsRoot, 'main-core-accounting-'))
    createSession({
      id: sessionId,
      title: 'Core checkpoint accounting',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
  })

  afterEach(async () => {
    clearMainProviderWorkingHistoryCache(sessionId)
    await closeDatabase()
    const relative = path.relative(testArtifactsRoot, storageRoot.value)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Unexpected test artifact directory.')
    }
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  it('reads the first unassigned session without creating Core tables', () => {
    const database = getDb()
    const schemaBefore = database.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all()
    expect(database.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?')
      .get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)).toBeUndefined()
    expect(loadHistory()).toMatchObject({ history: [], accountingMessages: [] })
    expect(database.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all()).toEqual(schemaBefore)
  })

  it('reads legacy history before any Core storage has been initialized', () => {
    const legacySessionId = 'legacy-accounting-history'
    createSession({ id: legacySessionId, title: 'Legacy history', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn({
      sessionId: legacySessionId,
      messageId: 'legacy-user',
      displayContent: 'Keep this original request.',
      modelContent: 'Keep this original request.',
      attachments: [],
    })
    commitCanonicalAssistantTurnTerminal({
      sessionId: legacySessionId,
      assistantMessageId: 'legacy-assistant',
      settlement: 'normal',
      content: 'Keep this original answer.',
      timestamp: Date.now(),
    })
    const rawBefore = getMessages(legacySessionId)
    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: legacySessionId,
      content: 'Continue.',
      pendingCurrentUser: true,
    })
    expect(result.history.map((item) => item.content)).toEqual(['Keep this original request.', 'Keep this original answer.'])
    expect(result.accountingMessages.map((item) => item.historySequence)).toEqual([1, 2])
    expect(resolveProviderVisibleCheckpointProjection(result.accountingMessages)).toBeUndefined()
    expect(getMessages(legacySessionId)).toEqual(rawBefore)
    expect(getDb().prepare('SELECT 1 FROM sqlite_schema WHERE name = ?')
      .get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)).toBeUndefined()
  })

  it('propagates a damaged existing checkpoint schema instead of reporting no checkpoints', async () => {
    await persist(25)
    getDb().exec(`ALTER TABLE ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} RENAME COLUMN summary_json TO missing_summary_json`)
    expect(loadHistory).toThrow(/summary_json/u)
  })

  it.each([undefined, 15])('ignores pre-checkpoint retained usage with observedAt %s', async (observedAt) => {
    const storage = await persist(observedAt)
    const canonicalBefore = await storage.load(sessionId)
    const rawRowsBefore = getMessages(sessionId)
    const result = loadHistory()

    expect(result.history.map((item) => item.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    expect(result.accountingMessages.map((item) => item.historySequence)).toEqual([1, 2, 4, 5])
    expect(result.accountingMessages.map((item) => item.content)).toEqual(result.history.map((item) => item.content))
    const projected = resolveProviderVisibleCheckpointProjection(result.accountingMessages)
    expect(projected?.fold).toMatchObject({ sourceMessageCount: 3, summary: 'Continuation summary 20.' })
    expect(projected?.tailMessages.map((item) => item.id)).toEqual(['user-2', 'assistant-2'])
    expect(resolveChatDispatchProviderUsageBaseline(budgetInput(result))).toBeUndefined()
    const { contextEstimate } = resolveChatDispatchContextBudget(budgetInput(result))
    expect(contextEstimate.usageSource).toBe('estimated')
    expect(resolveChatDispatchInitialInputTokenEstimate(contextEstimate)).toBeUndefined()
    expect(JSON.stringify(result.history)).not.toContain('Continuation summary')
    expect(getMessages(sessionId)).toEqual(rawRowsBefore)
    expect(await storage.load(sessionId)).toEqual(canonicalBefore)
  })

  it('keeps fresh usage at the original parallel history index after hidden tool rows', async () => {
    await persist(25)
    const result = loadHistory()
    expect(result.accountingMessages.at(-1)?.meta?.contextAccounting).toMatchObject({ observedAt: 25, anchorTokens: 100_000 })
    const anchor = resolveProviderVisibleContextAnchor(result.accountingMessages, {
      modelId: identity.model,
      backendType: identity.backendType,
      contextWindowIdentity: identity,
    })
    expect(anchor).toMatchObject({ index: 3, tokens: 100_000, countSource: 'provider_usage' })
    const delta = estimateProviderVisibleContext({
      messages: result.history.slice(3),
      systemPromptTokenEstimate: 0,
      liveToolsSchemaTokenEstimate: 0,
      contextWindowTokens: contextWindowCapability.tokens,
      contextWindowStatus: contextWindowCapability.status,
      contextWindowSource: contextWindowCapability.source,
    })
    expect(resolveChatDispatchProviderUsageBaseline(budgetInput(result))).toMatchObject({
      tokens: 100_000 + delta.estimatedProviderPromptTokens,
      source: 'provider_usage_with_estimated_delta',
    })
  })

  it('uses the latest of repeated manual checkpoints on the same raw assistant', async () => {
    await persist(25, true)
    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId,
      content: 'Continue the task.',
      pendingCurrentUser: true,
      backendType: identity.backendType,
    })
    expect(result.accountingMessages.at(-1)?.meta?.contextCompactionFolds).toHaveLength(2)
    expect(resolveProviderVisibleCheckpointProjection(result.accountingMessages)).toMatchObject({
      fold: { id: 'harness-core-context-compaction:checkpoint-40', sourceMessageCount: 5 },
      tailMessages: [],
    })
    expect(resolveChatDispatchProviderUsageBaseline(budgetInput(result))).toBeUndefined()
  })
})

describe('Main Provider user-content append-only replay', () => {
  const sessionId = 'append-only-sidecar-session'

  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-user-projection-'))
  })

  afterEach(async () => {
    clearChatDispatchProviderPayloadSignature(sessionId)
    clearMainProviderWorkingHistoryCache(sessionId)
    resetMainProviderUserContentProjectionStoreForTest()
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  it('restores exact hydrated bytes after restart and only appends the next turn', async () => {
    createSession({ id: sessionId, title: 'Append only', createdAt: 1, updatedAt: 1 })
    admitCanonicalUserTurn({
      sessionId,
      messageId: 'user-1',
      displayContent: 'first request',
      modelContent: 'first request',
      attachments: [],
    })
    const firstProviderContent = [
      'first request',
      '<runtime_context_hydration authority="host">first exact state</runtime_context_hydration>',
    ].join('\n')
    getMainProviderUserContentProjectionStore().commitVerified({
      sessionId,
      messageId: 'user-1',
      historySequence: 1,
      expectedHistoryRevision: 1,
      expectedPersistedContent: 'first request',
      summarySafeContent: 'first request',
      providerContent: firstProviderContent,
      now: 2,
    })
    const firstHistory = loadMainProviderVisibleHistoryFromDatabase({ sessionId, content: '' }).history
    expect(firstHistory.map((message) => message.content)).toEqual([firstProviderContent])
    expect(observeChatDispatchProviderPayloadSignature({
      sessionId,
      messages: firstHistory,
      systemPrompt: 'stable system',
      allowedTools: [],
      capabilityEntries: [],
      turnIntent: 'generic_chat',
    })).toBeUndefined()

    clearMainProviderWorkingHistoryCache(sessionId)
    resetMainProviderUserContentProjectionStoreForTest()
    await closeDatabase()

    commitCanonicalAssistantTurnTerminal({
      sessionId,
      assistantMessageId: 'assistant-1',
      settlement: 'normal',
      content: 'first response',
      timestamp: 3,
    })
    admitCanonicalUserTurn({
      sessionId,
      messageId: 'user-2',
      displayContent: 'second request',
      modelContent: 'second request',
      attachments: [],
    })
    const secondProviderContent = [
      'second request',
      '<runtime_context_hydration authority="host">second exact state</runtime_context_hydration>',
    ].join('\n')
    expect(getSessionHistoryRevision(sessionId)).toBe(4)
    getMainProviderUserContentProjectionStore().commitVerified({
      sessionId,
      messageId: 'user-2',
      historySequence: 3,
      expectedHistoryRevision: 4,
      expectedPersistedContent: 'second request',
      summarySafeContent: 'second request',
      providerContent: secondProviderContent,
      now: 5,
    })
    const nextHistory = loadMainProviderVisibleHistoryFromDatabase({
      sessionId,
      content: 'second request',
      rawUserContent: 'second request',
      userMessageId: 'user-2',
    }).history
    const nextMessages = [...nextHistory, { role: 'user' as const, content: secondProviderContent }]

    expect(nextHistory[0]?.content).toBe(firstProviderContent)
    expect(observeChatDispatchProviderPayloadSignature({
      sessionId,
      messages: nextMessages,
      systemPrompt: 'stable system',
      allowedTools: [],
      capabilityEntries: [],
      turnIntent: 'generic_chat',
    })).toMatchObject({
      firstDifferentSection: 'messages',
      firstDifferentMessageIndex: 1,
      firstDifferentMessageRole: 'assistant',
      messagePrefixStatus: 'append_only',
    })
  })
})

describe('provider history normalizer', () => {
  it('retains the explicit invalid-arguments marker and raw JSON for a failed call', () => {
    const invalidCall = {
      id: 'invalid',
      name: 'read_file',
      arguments: null,
      argumentsJson: '{"path":',
      status: 'failed' as const,
      result: 'Invalid JSON; not executed.',
    }
    expect(normalizeProviderHistoryToolCalls('assistant', [invalidCall])).toEqual([invalidCall])
  })

  it('preserves a valid opaque transcript reference and its segment marker', () => {
    const reference = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey: `sha256:${'a'.repeat(64)}`,
      turnSequence: 1,
      toolCallId: 'toolu-1',
    })
    const toolCalls = normalizeProviderHistoryToolCalls('assistant', [{
      id: 'toolu-1',
      name: 'file_read',
      arguments: { path: 'README.md' },
      status: 'completed',
      result: '{"ok":true}',
      providerToolCallRef: reference,
    }])

    expect(toolCalls?.[0]?.providerToolCallRef).toEqual(reference)
    expect(normalizeProviderHistorySegments('assistant', [
      { type: 'text', content: 'Inspecting.' },
      { type: 'tool', toolCallId: 'toolu-1' },
      { type: 'tool', toolCallId: 'unknown' },
    ], toolCalls ?? [])).toEqual([
      { type: 'text', content: 'Inspecting.' },
      { type: 'tool', toolCallId: 'toolu-1', providerToolCallRef: reference },
    ])
  })

  it('keeps reused raw ids distinct through segment references', () => {
    const first = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'reused' })
    const second = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 2, toolCallId: 'reused' })
    const toolCalls = normalizeProviderHistoryToolCalls('assistant', [first, second].map((providerToolCallRef) => ({
      id: 'reused',
      name: 'file_read',
      arguments: {},
      status: 'completed',
      providerToolCallRef,
    }))) ?? []

    expect(normalizeProviderHistorySegments('assistant', [
      { type: 'tool', toolCallId: 'reused', providerToolCallRef: first },
      { type: 'tool', toolCallId: 'reused', providerToolCallRef: second },
    ], toolCalls)).toEqual([
      { type: 'tool', toolCallId: 'reused', providerToolCallRef: first },
      { type: 'tool', toolCallId: 'reused', providerToolCallRef: second },
    ])
  })

  it('drops malformed-present, contradictory, ambiguous duplicate, and conflicting segment references', () => {
    expect(normalizeProviderHistoryToolCalls('assistant', [{
      id: 'toolu-1',
      name: 'file_read',
      arguments: {},
      status: 'completed',
      providerToolCallRef: { protocol: 'anthropic-messages', transcriptKey: 'not-a-digest' },
    }])).toBeUndefined()
    expect(normalizeProviderHistoryToolCalls('assistant', [{
      id: 'toolu-1',
      name: 'file_read',
      arguments: {},
      status: 'completed',
      providerToolCallRef: undefined,
    }])).toBeUndefined()

    const contradictory = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey: `sha256:${'d'.repeat(64)}`,
      turnSequence: 3,
      toolCallId: 'different-id',
    })
    expect(normalizeProviderHistoryToolCalls('assistant', [{
      id: 'reused',
      name: 'file_read',
      arguments: {},
      status: 'completed',
      providerToolCallRef: contradictory,
    }])).toBeUndefined()
    expect(normalizeProviderHistoryToolCalls('assistant', [
      { id: 'reused', name: 'file_read', arguments: {}, status: 'completed' },
      { id: 'reused', name: 'file_write', arguments: {}, status: 'failed' },
    ])).toBeUndefined()

    const reference = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey: `sha256:${'a'.repeat(64)}`,
      turnSequence: 5,
      toolCallId: 'call-1',
    })
    const protocolConflict = createProviderToolCallReference({ ...reference, protocol: 'openai-compatible' })
    const transcriptConflict = createProviderToolCallReference({ ...reference, transcriptKey: `sha256:${'b'.repeat(64)}` })
    const toolCalls = normalizeProviderHistoryToolCalls('assistant', [{
      id: 'call-1',
      name: 'file_read',
      arguments: {},
      status: 'completed',
      providerToolCallRef: reference,
    }]) ?? []

    expect(normalizeProviderHistorySegments('assistant', [
      { type: 'tool', toolCallId: 'call-1', providerToolCallRef: protocolConflict },
      { type: 'tool', toolCallId: 'call-1', providerToolCallRef: transcriptConflict },
      { type: 'tool', toolCallId: 'call-1', providerToolCallRef: undefined },
    ], toolCalls)).toBeUndefined()
  })

  it('preserves assistant segment ordering across >4,096 segments and >4 MiB of text', () => {
    const rawToolCalls = Array.from({ length: 2_050 }, (_, index) => ({
      id: `call-${index}`,
      name: 'file_read',
      arguments: {},
      status: 'completed' as const,
    }))
    const toolCalls = normalizeProviderHistoryToolCalls('assistant', rawToolCalls) ?? []
    const largeChunk = 'x'.repeat(2_100)
    const inputSegments = rawToolCalls.flatMap((call, index) => [
      { type: 'text', content: `${largeChunk}-${index}` },
      { type: 'tool', toolCallId: call.id },
    ])
    inputSegments.push({ type: 'text', content: 'final-summary' })
    expect(inputSegments.length).toBeGreaterThan(4_096)

    const normalized = normalizeProviderHistorySegments('assistant', inputSegments, toolCalls)
    expect(normalized).toHaveLength(inputSegments.length)
    expect(normalized?.at(0)).toEqual({ type: 'text', content: `${largeChunk}-0` })
    expect(normalized?.at(1)).toEqual({ type: 'tool', toolCallId: 'call-0' })
    expect(normalized?.at(-1)).toEqual({ type: 'text', content: 'final-summary' })
  })
})

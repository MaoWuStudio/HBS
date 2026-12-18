// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createHarnessCore, DEFAULT_HARNESS_CONFIG, HARNESS_NESTED_TOOL_METADATA_KEY, projectModelMessages } from '@hongbaoshu/harness-core'
import type {
  HarnessContextCheckpoint,
  HarnessMessage,
  HarnessSessionSnapshot,
  HarnessTurnSnapshot,
  JsonObject,
} from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { readToolCallApprovalReview } from '@shared/runtime/readback/toolCallDisplay'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getSessionById,
} from './app-database'
import {
  readHbsHarnessCoreSessionHistory,
  readHbsHarnessCoreInterruptedContinuation,
  readHbsHarnessCoreRetryableContinuation,
  readHbsHarnessCoreSamplingRetry,
  readHbsHarnessCoreTurnHistoryCommit,
  readSessionApprovalReviews,
  readHbsHarnessCoreSessionHistoryInDatabase,
  readHbsHarnessCoreSessionMessagePageInDatabase,
} from './hbs-harness-core-session-history-read'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
} from './hbs-harness-core-session-profile'
import {
  HbsHarnessStorage,
  readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase,
} from './hbs-harness-storage'
import {
  createHbsHarnessCoreAssistantMetadata,
  HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY,
} from './hbs-harness-core-presentation'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from './harness-session-transcript-owner'
import { projectRendererMessagePage, projectRendererSessionHistoryMutationWithSession } from '../renderer-message-page-read-model'
import { readRendererToolResultTextInDatabase } from '../renderer-tool-result-readback'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'

function textMessage(
  id: string,
  role: HarnessMessage['role'],
  text: string,
  createdAt: number,
): HarnessMessage {
  return {
    id,
    role,
    content: [{ type: 'text', text }],
    createdAt,
  }
}

function snapshot(input: Readonly<{
  revision: number
  messages: readonly HarnessMessage[]
  turn: HarnessTurnSnapshot
  updatedAt: number
}>): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id: 'core-read-session',
    revision: input.revision,
    createdAt: 10,
    updatedAt: input.updatedAt,
    modelId: 'model-1',
    messages: input.messages,
    turns: [input.turn],
    contextCheckpoints: [],
  }
}

describe('HBS Harness Core session history read model', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-history-read-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  it('keeps generated image bytes out of successive turn commits and restores them for an explicit assistant preview', async () => {
    const sessionId = 'core-read-session'
    createSession({ id: sessionId, title: 'Images', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const large = Buffer.alloc(1024 * 1024, 73).toString('base64')
    const original = 'dXNlcg=='
    const image = (data: string) => ({ type: 'image' as const, name: 'picture.png', source: { type: 'base64' as const, mediaType: 'image/png', data } })
    const call = { id: 'generate', name: 'generate_image', arguments: {}, argumentsJson: '{}' }
    const messages: HarnessMessage[] = [
      { ...textMessage('u', 'user', '', 10), content: [image(original)] },
      { ...textMessage('a', 'assistant', '', 11), toolCalls: [call] },
      { ...textMessage('r', 'tool', '', 12), content: [{ type: 'text', text: 'Generated' }, image(large)],
        toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false } },
      textMessage('end', 'assistant', 'done', 13),
    ]
    const turn: HarnessTurnSnapshot = { id: 't', status: 'completed', inputMessageId: 'u', assistantMessageId: 'end', startedAt: 10, completedAt: 13, outputMessageIds: ['a', 'r', 'end'] }
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const seed = snapshot({ revision: 0, messages, updatedAt: 13, turn })
    await storage.save(seed, null)
    const next = { id: 'next', inputMessageId: 'next-u', assistantMessageId: 'next-a', status: 'running' as const, startedAt: 14, outputMessageIds: [] }
    const admitted = { ...seed, revision: 1, updatedAt: 14, messages: [...messages, textMessage('next-u', 'user', 'again', 14)], turns: [turn, next] }
    await storage.save(admitted, 0)
    const commit = (expectedStatus: 'running' | 'completed') => {
      const receipt = readHbsHarnessCoreTurnHistoryCommit({ sessionId, turnId: next.id, inputMessageId: 'next-u', assistantMessageId: 'next-a', expectedStatus })
      const page = projectRendererMessagePage(sessionId, receipt.messagePage)
      expect(JSON.stringify(page).length).toBeLessThan(16_384)
      const attachment = page.messages.find(m => m.id === 'u')?.attachments?.[0]
      expect(attachment).toMatchObject({ imageReadbackDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) })
      expect(attachment).not.toHaveProperty('content')
      const owner = page.messages.find(m => m.id === 'a')
      expect(owner?.attachments).toEqual([{ type: 'image', name: 'picture.png', mimeType: 'image/png', imageReadbackDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }])
      expect(owner?.toolCalls?.[0]).toMatchObject({ status: 'completed', result: 'Generated' })
    }
    commit('running')
    await storage.save({ ...admitted, revision: 2, updatedAt: 15, messages: [...admitted.messages, textMessage('next-a', 'assistant', 'ok', 15)],
      turns: [turn, { ...next, status: 'completed', completedAt: 15, outputMessageIds: ['next-a'] }] }, 1)
    commit('completed')
    const db = getDb()
    const full = db.transaction(() => projectRendererMessagePage(sessionId, readHbsHarnessCoreSessionMessagePageInDatabase(db, {
      sessionId, aroundMessageId: 'a', limit: 1, includeAssistantImageContent: true,
    })))()
    expect(full.messages[0]?.attachments?.[0]?.content).toBe(large)
    const user = db.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(db, {
      sessionId, aroundMessageId: 'u', limit: 1, includeAssistantImageContent: true,
    }))()
    expect(projectRendererMessagePage(sessionId, user).messages[0]?.attachments?.[0]?.content).toBe(original)
    expect((await storage.load(sessionId))!.messages[2]?.content).toEqual(messages[2]!.content)
  })

  it('defers a settled command on the first page after reopening the real Core database', async () => {
    const sessionId = 'core-read-session'
    createSession({ id: sessionId, title: 'Long command', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const user = textMessage('user', 'user', 'Run the sample.', 10)
    const call = { id: 'command-call', name: 'exec_command', arguments: {}, argumentsJson: '{}' }
    const assistant: HarnessMessage = { ...textMessage('call', 'assistant', '', 11), toolCalls: [call] }
    const output = 'Line of synthetic output.\n'.repeat(4_096)
    const result: HarnessMessage = {
      ...textMessage('result', 'tool', JSON.stringify({ ok: true, data: { output, exit_code: 0 } }), 12),
      toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false },
    }
    const terminal = textMessage('terminal', 'assistant', 'Done.', 13)
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot({
      revision: 0, updatedAt: 13, messages: [user, assistant, result, terminal],
      turn: { id: 'turn', inputMessageId: user.id, assistantMessageId: terminal.id,
        status: 'completed', startedAt: 10, completedAt: 13, outputMessageIds: [assistant.id, result.id, terminal.id] },
    }), null)
    await closeDatabase()
    const database = getDb()
    const page = database.transaction(() => projectRendererMessagePage(sessionId,
      readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId, deferLargeToolResults: true }), true))()
    const restored = page.messages.find((message) => message.id === assistant.id)?.toolCalls?.[0]
    expect(restored?.result?.length).toBeLessThan(512)
    expect(restored?.resultReadback).toBeDefined()
    const first = database.transaction(() => readRendererToolResultTextInDatabase(database, {
      ...restored!.resultReadback!, offset: 0,
    }))()
    expect(first.nextOffset).toBe(first.text.length)
    expect(first.text).toBe(output.slice(0, first.nextOffset!))
    const current = readHbsHarnessCoreTurnHistoryCommit({ sessionId, turnId: 'turn', inputMessageId: user.id,
      assistantMessageId: terminal.id, expectedStatus: 'completed' })
    const toolOnCommit = (commit: typeof current) => projectRendererSessionHistoryMutationWithSession(commit)
      .messagePage.messages.find(m => m.id === assistant.id)?.toolCalls?.[0]
    const ordinary = database.transaction(() => projectRendererMessagePage(sessionId,
      readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId })))()
    expect(toolOnCommit(current)).toEqual(restored)
    expect(toolOnCommit(current)?.resultReadback).toBeDefined()
    expect(ordinary.messages.find(message => message.id === assistant.id)?.toolCalls?.[0]?.result).toContain(output.slice(0, 20))
    expect(JSON.stringify(toolOnCommit(current)).length).toBeLessThan(output.length / 10)
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const previous = (await storage.loadForTurn(sessionId))!
    await storage.save({ ...previous, revision: 1, updatedAt: 15,
      messages: [...previous.messages, textMessage('next', 'user', 'Continue.', 15)],
      turns: [...previous.turns, { id: 'next-turn', inputMessageId: 'next', assistantMessageId: 'next-answer',
        status: 'running', startedAt: 15, outputMessageIds: [] }] }, 0)
    const historical = readHbsHarnessCoreTurnHistoryCommit({ sessionId, turnId: 'next-turn', inputMessageId: 'next',
      assistantMessageId: 'next-answer', expectedStatus: 'running' })
    expect(toolOnCommit(historical)).toEqual(restored)

  })

  it('retains and pages a program with more child records than the visible message window', async () => {
    createSession({ id: 'core-read-session', title: 'Program', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const messages: HarnessMessage[] = [textMessage('user', 'user', 'Aggregate.', 10), {
      ...textMessage('program-message', 'assistant', '', 11), toolCalls: [{ id: 'program', name: 'run_code', arguments: {}, argumentsJson: '{}' }],
      assistantParts: [{ type: 'tool_call', callId: 'program' }],
    }]
    for (let index = 0; index < 70; index += 1) {
      const call = { id: `child-${index}`, name: 'read', arguments: { index }, argumentsJson: JSON.stringify({ index }) }
      const metadata = { [HARNESS_NESTED_TOOL_METADATA_KEY]: { parentCallId: 'program', modelTurn: 1 } }
      messages.push({ ...textMessage(`child-message-${index}`, 'assistant', '', 12 + index * 2), toolCalls: [call], modelVisibility: 'history_only', metadata },
        { ...textMessage(`child-result-${index}`, 'tool', `retained ${index}`, 13 + index * 2), toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false }, modelVisibility: 'history_only', metadata })
    }
    messages.push({ ...textMessage('program-result', 'tool', '70 records', 160), toolResult: { callId: 'program', toolName: 'run_code', status: 'completed', isError: false } }, textMessage('final', 'assistant', 'Done.', 161))
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    // Admission and settlement arrive as separate durable checkpoints in production.
    for (const [revision, count] of [2, 3, 4].entries()) {
      const prefix = messages.slice(0, count)
      await storage.save(snapshot({ revision, updatedAt: prefix.at(-1)!.createdAt + 1, messages: prefix,
        turn: { id: 'program-turn', inputMessageId: 'user', assistantMessageId: 'final', status: 'running', startedAt: 10, outputMessageIds: prefix.slice(1).map(message => message.id) },
      }), revision === 0 ? null : revision - 1)
      expect((await storage.load('core-read-session'))!.messages).toHaveLength(count)
    }
    await storage.save(snapshot({ revision: 3, updatedAt: 162, messages, turn: { id: 'program-turn', inputMessageId: 'user', assistantMessageId: 'final', status: 'completed', startedAt: 10, completedAt: 162, outputMessageIds: messages.slice(1).map(message => message.id) } }), 2)
    expect((await storage.load('core-read-session'))!.messages).toHaveLength(messages.length)
    const full = readHbsHarnessCoreSessionHistory({ sessionId: 'core-read-session' })
    expect(full.messageCount).toBe(3)
    expect(full.messages.map(message => message.id)).toEqual(['user', 'program-message', 'final'])
    const commit = readHbsHarnessCoreTurnHistoryCommit({ sessionId: 'core-read-session', turnId: 'program-turn',
      inputMessageId: 'user', assistantMessageId: 'final', expectedStatus: 'completed' })
    expect(commit.messagePage).toEqual(full.messagePage)
    const page = getDb().transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), { sessionId: 'core-read-session', limit: 1, beforeMessageId: 'final' }))()
    expect(page.messages.map(message => message.id)).toEqual(['program-message'])
    expect(JSON.parse(page.messages[0]!.toolCalls!)).toHaveLength(71)
    expect(JSON.parse(page.messages[0]!.segments!)).toHaveLength(71)
    expect(page.hasMore).toBe(true)

    const database = getDb()
    const getPage = (cursor: { afterMessageId?: string; aroundMessageId?: string }, limit = 1) => database.transaction(() =>
      readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId: 'core-read-session', limit, ...cursor }))()
    const forward = getPage({ afterMessageId: 'user' })
    expect(forward.messages.map(message => message.id)).toEqual(['program-message'])
    expect(JSON.parse(forward.messages[0]!.toolCalls!)).toHaveLength(71)
    expect(forward).toMatchObject({ hasMore: true, hasNewer: true })
    const around = getPage({ aroundMessageId: 'program-message' }, 3)
    expect(around.messages.map(message => message.id)).toEqual(['user', 'program-message', 'final'])
    expect(around).toMatchObject({ hasMore: false, hasNewer: false })
    expect(getPage({ afterMessageId: 'program-message' })).toMatchObject({ messages: [expect.objectContaining({ id: 'final' })], hasNewer: false })
    expect(getPage({ aroundMessageId: 'child-result-1' }).messages).toEqual([])
  })

  it('hydrates exact cancelled reviews when the terminal metadata lives outside the requested page', async () => {
    createSession({ id: 'core-read-session', title: 'Review', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const messages: HarnessMessage[] = [textMessage('user-review', 'user', 'Review actions', 10)]
    for (let index = 1; index <= 3; index++) messages.push({
      ...textMessage(`review-action-${index}`, 'assistant', '', 10 + index * 2),
      toolCalls: [{ id: 'reused', name: 'test_action', arguments: { index }, argumentsJson: JSON.stringify({ index }) }],
    }, {
      ...textMessage(`review-result-${index}`, 'tool', 'Cancelled', 11 + index * 2),
      toolResult: { callId: 'reused', toolName: 'test_action', status: 'indeterminate', isError: true },
    })
    const reviews = [1, 2, 3].map(index => ({ sessionId: 'core-read-session', assistantMessageId: `review-action-${index}`, revision: index,
      providerToolCallRef: { schemaVersion: 1, authority: 'host-provider-transcript', protocol: 'openai-compatible', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: index, toolCallId: 'reused' },
      review: { requestId: `review-${index}`, state: 'denied', riskLevel: 'high', rationale: `Reason ${index}`, model: 'reviewer', durationMs: 1, attemptCount: 1,
        ...(index === 1 ? {} : { diagnostics: { provider: 'xai', model: 'grok-4.7', reasoningEffort: 'low', attempt: 1, stage: 'sampling', elapsedMs: 1000,
          stageMs: { preparing: 0, sampling: 1000, investigating: 0, finalizing: 0 }, modelSteps: 1, toolCalls: 0,
          modelUsage: [{ modelRequestId: `review-${index}:sample`, attempt: 1, provider: 'xai', model: 'grok-4.7', phase: 'sampling', tokens: index === 2 ? { inputTokens: 10 } : { inputTokens: 30, outputTokens: 20, totalTokens: 50 }, final: index === 3 }] } }) },
    }))
    messages.push({ ...textMessage('review-terminal', 'assistant', 'Stopped', 18), metadata: JSON.parse(JSON.stringify({ hbsApprovalReviews: reviews })) as JsonObject })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(snapshot({ revision: 0, updatedAt: 20, messages, turn: { id: 'review-turn', status: 'cancelled', startedAt: 10, completedAt: 20, inputMessageId: 'user-review', assistantMessageId: 'review-terminal', outputMessageIds: messages.slice(1).map(message => message.id) } }), null)
    let beforeMessageId = 'review-terminal'
    for (const index of [3, 2, 1]) {
      const page = getDb().transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), { sessionId: 'core-read-session', limit: 1, beforeMessageId }))()
      expect(page.messages).toHaveLength(1)
      const [message] = page.messages
      expect(message.id).toBe(`review-action-${index}`)
      const calls = JSON.parse(message.toolCalls!) as { displayJson?: string }[]
      expect(readToolCallApprovalReview(calls[0].displayJson)?.rationale).toBe(`Reason ${index}`)
      expect(readToolCallApprovalReview(calls[0].displayJson)?.diagnostics?.modelUsage).toEqual(reviews[index - 1].review.diagnostics?.modelUsage)
      beforeMessageId = message.id
    }
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: 'core-read-session', throughMessageId: 'review-terminal', targetSession: { id: 'review-branch', title: 'Review branch', createdAt: 30, updatedAt: 30 } })
    const branchPage = getDb().transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), { sessionId: 'review-branch', limit: 1, beforeMessageId: 'review-terminal' }))()
    expect(branchPage.messages[0].id).toBe('review-action-3')
    expect(readToolCallApprovalReview(JSON.parse(branchPage.messages[0].toolCalls!)[0].displayJson)?.rationale).toBe('Reason 3')
    const branchHistory = readHbsHarnessCoreSessionHistory({ sessionId: 'review-branch' })
    const terminalMetadata = JSON.parse(branchHistory.messages.find(message => message.id === 'review-terminal')!.metadata!)
    expect(terminalMetadata.hbsApprovalReviews.every((event: { sessionId: string }) => event.sessionId === 'review-branch')).toBe(true)
    const source = await storage.load('core-read-session')
    expect(source!.messages.at(-1)!.metadata?.hbsApprovalReviews).toEqual(reviews)
    expect(JSON.stringify(projectModelMessages(source!, DEFAULT_HARNESS_CONFIG))).not.toContain('modelUsage')
    await closeDatabase()
    const restored = readSessionApprovalReviews('core-read-session')
    expect(restored).toHaveLength(3)
    expect(restored[0].review.diagnostics?.modelUsage).toBeUndefined()
    expect(restored[1].review.diagnostics?.modelUsage?.[0]).toMatchObject({ final: false, tokens: { inputTokens: 10 } })
    expect(restored[2].review.diagnostics?.modelUsage?.[0].tokens.totalTokens).toBe(50)
    expect(readSessionApprovalReviews('missing')).toEqual([])
  })

  it('atomically returns exact projected history, safe session data and turn settlement', async () => {
    createSession({
      id: 'core-read-session',
      title: '新对话',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        rendererOwned: 'visible',
        providerRuntimeStateV1: { resumeToken: 'main-only' },
      },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const user = textMessage('user-1', 'user', '  Find radiology.  ', 10)
    const runningTurn: HarnessTurnSnapshot = {
      id: 'turn-1',
      status: 'running',
      startedAt: 10,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      assistantMetadata: createHbsHarnessCoreAssistantMetadata({
        requestId: 'request-1',
        userMessageId: 'user-1',
        modelId: 'model-1',
      }),
      outputMessageIds: [],
      runtimeId: 'runtime-1',
      modelId: 'model-1',
    }
    await storage.save(snapshot({
      revision: 0,
      messages: [user],
      turn: runningTurn,
      updatedAt: 10,
    }), null)
    const assistant: HarnessMessage = {
      ...textMessage('assistant-1', 'assistant', 'Take the east lift.', 11),
      metadata: runningTurn.assistantMetadata,
    }
    const completedTurn: HarnessTurnSnapshot = {
      ...runningTurn,
      status: 'completed',
      completedAt: 12,
      outputMessageIds: ['assistant-1'],
    }
    await storage.save(snapshot({
      revision: 1,
      messages: [user, assistant],
      turn: completedTurn,
      updatedAt: 12,
    }), 0)

    const result = readHbsHarnessCoreSessionHistory({
      sessionId: 'core-read-session',
      limit: 1,
      turnId: 'turn-1',
    })

    expect(result).toMatchObject({
      transcriptOwner: 'core_v1',
      messageCount: 2,
      historyRevision: 2,
      coreRevision: 1,
      session: {
        id: 'core-read-session',
        title: 'Find radiology.',
        messageCount: 2,
        metadata: { rendererOwned: 'visible' },
      },
      messagePage: {
        messages: [{ id: 'assistant-1', content: 'Take the east lift.' }],
        hasMore: true,
        historyRevision: 2,
        firstHistorySequence: 2,
        lastHistorySequence: 2,
      },
      turnSettlement: {
        id: 'turn-1',
        status: 'completed',
        completedAt: 12,
        inputMessageId: 'user-1',
        assistantMessageId: 'assistant-1',
        assistantMetadata: expect.objectContaining({
          hbsPresentationV1: expect.objectContaining({ requestId: 'request-1' }),
        }),
        outputMessageIds: ['assistant-1'],
      },
    })
    expect(result.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    expect(JSON.stringify(result)).not.toContain('harnessCoreMessageV1')
    expect(JSON.stringify(result)).not.toContain('main-only')
    expect(getSessionById('core-read-session')?.metadata).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
    )
  })

  it('rehydrates the durable checkpoint summary without inserting a transcript message', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Checkpoint projection',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const user = textMessage('user-checkpoint', 'user', 'Summarize this.', 10)
    const assistant = textMessage('assistant-checkpoint', 'assistant', 'Working context.', 11)
    const summary = `# Context summary\n\n${'保留完整的工作连续性。'.repeat(600)}`
    const oversizedSummary = 'x'.repeat(70_000)
    const nulSummary = 'unsafe\0summary'
    const checkpoint: HarnessContextCheckpoint = {
      id: 'checkpoint-reload-1',
      createdAt: 12,
      sourceMessageCount: 2,
      sourceMessageIds: [user.id, assistant.id],
      summary: [{ type: 'text', text: summary }],
      estimatedTokensBefore: 1_200,
      estimatedTokensAfter: 400,
      metadata: { contextCompactionMode: 'manual', outputTokens: 220 },
    }
    const laterCheckpoint: HarnessContextCheckpoint = {
      ...checkpoint,
      id: 'checkpoint-reload-2',
      createdAt: 16,
      summary: [{ type: 'text', text: 'Later automatic checkpoint.' }],
      metadata: { contextCompactionMode: 'automatic', outputTokens: 20 },
    }
    const nonTextCheckpoint: HarnessContextCheckpoint = {
      ...checkpoint,
      id: 'checkpoint-non-text-presentation',
      createdAt: 13,
      summary: [{
        type: 'image',
        source: { type: 'url', url: 'https://example.test/image.png' },
      }],
    }
    const oversizedCheckpoint: HarnessContextCheckpoint = {
      ...checkpoint,
      id: 'checkpoint-oversized-presentation',
      createdAt: 14,
      summary: [{
        type: 'text',
        text: oversizedSummary,
      }],
    }
    const nulCheckpoint: HarnessContextCheckpoint = {
      ...checkpoint,
      id: 'checkpoint-nul-presentation',
      createdAt: 15,
      summary: [{ type: 'text', text: nulSummary }],
    }
    const turn: HarnessTurnSnapshot = {
      id: 'turn-checkpoint',
      status: 'completed',
      startedAt: 10,
      completedAt: 11,
      inputMessageId: user.id,
      assistantMessageId: assistant.id,
      outputMessageIds: [assistant.id],
    }
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save({
      schemaVersion: 1,
      id: 'core-read-session',
      revision: 0,
      createdAt: 10,
      updatedAt: 16,
      messages: [user, assistant],
      turns: [turn],
      contextCheckpoints: [
        checkpoint,
        nonTextCheckpoint,
        oversizedCheckpoint,
        nulCheckpoint,
        laterCheckpoint,
      ],
    }, null)

    const result = readHbsHarnessCoreSessionHistory({
      sessionId: 'core-read-session',
    })
    const projectedAssistant = result.messages.find((message) => message.id === assistant.id)
    const metadata = JSON.parse(projectedAssistant?.metadata ?? '{}') as Record<string, unknown>
    expect(metadata.contextCompactionFolds).toEqual([
      expect.objectContaining({
        id: 'harness-core-context-compaction:checkpoint-reload-1',
        summary,
        trigger: 'manual',
        sourceMessageCount: 2,
        refs: ['harness-core:checkpoint-reload-1'],
      }),
      expect.objectContaining({
        id: 'harness-core-context-compaction:checkpoint-oversized-presentation',
        summary: oversizedSummary,
      }),
      expect.objectContaining({
        id: 'harness-core-context-compaction:checkpoint-nul-presentation',
        summary: nulSummary,
      }),
      expect.objectContaining({
        id: 'harness-core-context-compaction:checkpoint-reload-2',
        summary: 'Later automatic checkpoint.',
        trigger: 'auto_budget',
      }),
    ])
    expect(result.messageCount).toBe(2)
    expect(result.messages).toHaveLength(2)

    const database = getDb()
    const page = database.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(
      database,
      { sessionId: 'core-read-session', limit: 1 },
    ))()
    expect(page.messages).toHaveLength(1)
    expect(JSON.parse(page.messages[0]?.metadata ?? '{}')).toMatchObject({
      contextCompactionFolds: [{
        id: 'harness-core-context-compaction:checkpoint-reload-1',
        summary,
        trigger: 'manual',
      }, {
        id: 'harness-core-context-compaction:checkpoint-oversized-presentation',
        summary: oversizedSummary,
      }, {
        id: 'harness-core-context-compaction:checkpoint-nul-presentation',
        summary: nulSummary,
      }, {
        id: 'harness-core-context-compaction:checkpoint-reload-2',
        summary: 'Later automatic checkpoint.',
        trigger: 'auto_budget',
      }],
    })
    expect((database.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?')
      .get('core-read-session') as { count: number }).count).toBe(2)
  })

  it('does not attach a checkpoint to an older page when its true anchor is later', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Checkpoint page anchor',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const firstUser = textMessage('user-page-anchor-1', 'user', 'First question.', 10)
    const firstAssistant = textMessage(
      'assistant-page-anchor-1',
      'assistant',
      'First answer.',
      11,
    )
    const secondUser = textMessage('user-page-anchor-2', 'user', 'Second question.', 12)
    const secondAssistant = textMessage(
      'assistant-page-anchor-2',
      'assistant',
      'Second answer.',
      13,
    )
    const messages = [firstUser, firstAssistant, secondUser, secondAssistant]
    const checkpoint: HarnessContextCheckpoint = {
      id: 'checkpoint-page-anchor',
      createdAt: 14,
      sourceMessageCount: messages.length,
      sourceMessageIds: messages.map((message) => message.id),
      summary: [{ type: 'text', text: 'Summary anchored to the second answer.' }],
      estimatedTokensBefore: 100,
      estimatedTokensAfter: 40,
      metadata: { contextCompactionMode: 'manual' },
    }
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save({
      schemaVersion: 1,
      id: 'core-read-session',
      revision: 0,
      createdAt: 10,
      updatedAt: 14,
      messages,
      turns: [{
        id: 'turn-page-anchor-1',
        status: 'completed',
        startedAt: 10,
        completedAt: 11,
        inputMessageId: firstUser.id,
        assistantMessageId: firstAssistant.id,
        outputMessageIds: [firstAssistant.id],
      }, {
        id: 'turn-page-anchor-2',
        status: 'completed',
        startedAt: 12,
        completedAt: 13,
        inputMessageId: secondUser.id,
        assistantMessageId: secondAssistant.id,
        outputMessageIds: [secondAssistant.id],
      }],
      contextCheckpoints: [checkpoint],
    }, null)

    const database = getDb()
    const olderPage = database.transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId: 'core-read-session',
        limit: 2,
        beforeMessageId: secondUser.id,
      })
    ))()
    expect(olderPage.messages.map((message) => message.id)).toEqual([
      firstUser.id,
      firstAssistant.id,
    ])
    expect(JSON.parse(olderPage.messages[1]?.metadata ?? '{}'))
      .not.toHaveProperty('contextCompactionFolds')

    const latestPage = database.transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId: 'core-read-session',
        limit: 2,
      })
    ))()
    expect(latestPage.messages.map((message) => message.id)).toEqual([
      secondUser.id,
      secondAssistant.id,
    ])
    expect(JSON.parse(latestPage.messages[1]?.metadata ?? '{}')).toMatchObject({
      contextCompactionFolds: [{
        id: 'harness-core-context-compaction:checkpoint-page-anchor',
        summary: 'Summary anchored to the second answer.',
      }],
    })
  })

  it('projects every checkpoint attached to the visible message page', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Bounded checkpoint page',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const messages: HarnessMessage[] = []
    const turns: HarnessTurnSnapshot[] = []
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      const user = textMessage(
        `user-bounded-checkpoints-${turnIndex}`,
        'user',
        `Question ${turnIndex}.`,
        10 + turnIndex * 2,
      )
      const assistant = textMessage(
        `assistant-bounded-checkpoints-${turnIndex}`,
        'assistant',
        `Answer ${turnIndex}.`,
        11 + turnIndex * 2,
      )
      messages.push(user, assistant)
      turns.push({
        id: `turn-bounded-checkpoints-${turnIndex}`,
        status: 'completed',
        startedAt: user.createdAt,
        completedAt: assistant.createdAt,
        inputMessageId: user.id,
        assistantMessageId: assistant.id,
        outputMessageIds: [assistant.id],
      })
    }
    const checkpointsPerAnchor = 30
    const contextCheckpoints = messages
      .filter((message) => message.role === 'assistant')
      .flatMap((assistant, anchorIndex) => Array.from(
        { length: checkpointsPerAnchor },
        (_, checkpointIndex): HarnessContextCheckpoint => {
          const sourceMessageCount = (anchorIndex + 1) * 2
          return {
            id: `checkpoint-bounded-${anchorIndex}-${checkpointIndex}`,
            createdAt: 20 + anchorIndex * checkpointsPerAnchor + checkpointIndex,
            sourceMessageCount,
            sourceMessageIds: messages
              .slice(0, sourceMessageCount)
              .map((message) => message.id),
            summary: [{ type: 'text', text: `Summary ${anchorIndex}-${checkpointIndex}.` }],
            estimatedTokensBefore: 100,
            estimatedTokensAfter: 40,
            metadata: { contextCompactionMode: 'automatic' },
          }
        },
      ))
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save({
      schemaVersion: 1,
      id: 'core-read-session',
      revision: 0,
      createdAt: 10,
      updatedAt: 20 + contextCheckpoints.length,
      messages,
      turns,
      contextCheckpoints,
    }, null)

    const database = getDb()
    const visibleAssistantIds = messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.id)
    const projected = database.transaction(() => (
      readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(
        database,
        'core-read-session',
        visibleAssistantIds,
      )
    ))()
    expect(projected).toHaveLength(contextCheckpoints.length)
    for (const assistantId of visibleAssistantIds) {
      const checkpointCount = projected.filter(({ anchorMessageId }) => (
        anchorMessageId === assistantId
      )).length
      expect(checkpointCount).toBe(checkpointsPerAnchor)
    }
    expect(projected.every(({ checkpoint: projectedCheckpoint }) => (
      !('sourceMessageIds' in projectedCheckpoint)
    ))).toBe(true)

    const page = database.transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId: 'core-read-session',
        limit: messages.length,
      })
    ))()
    for (const assistantId of visibleAssistantIds) {
      const assistant = page.messages.find((message) => message.id === assistantId)
      const assistantMetadata = JSON.parse(assistant?.metadata ?? '{}') as {
        contextCompactionFolds?: unknown[]
      }
      expect(assistantMetadata.contextCompactionFolds).toHaveLength(checkpointsPerAnchor)
    }
  })

  it('reloads only normalized HBS-admitted Provider metadata from Core assistant metadata', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Provider metadata',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const user = textMessage('user-provider-meta', 'user', 'Continue without tools.', 30)
    const assistantMetadata = createHbsHarnessCoreAssistantMetadata({
      requestId: 'request-provider-meta',
      userMessageId: user.id,
      modelId: 'model-1',
      providerMessageMetadata: {
        providerStats: {
          source: 'hbs_core_tool_surface',
          status: 'warning',
          runtimeStatus: 'model_only',
          toolSurfaceStatus: 'model_only',
          reasonCode: 'hbs_permission_turn_environment_invalid',
          ignored: 'not-admitted',
        },
        arbitraryHostMetadata: { secret: 'host-secret' },
      },
    })
    const assistant: HarnessMessage = {
      ...textMessage('assistant-provider-meta', 'assistant', 'Model-only answer.', 31),
      metadata: {
        ...assistantMetadata,
        providerStats: {
          source: 'forged-arbitrary-core-metadata',
          reasonCode: 'must-not-cross',
        },
        arbitraryCoreMetadata: { secret: 'core-secret' },
        harnessCoreMessageV1: { secret: 'nested-core-secret' },
      },
    }
    const completedTurn: HarnessTurnSnapshot = {
      id: 'turn-provider-meta',
      status: 'completed',
      startedAt: 30,
      completedAt: 32,
      inputMessageId: user.id,
      assistantMessageId: assistant.id,
      assistantMetadata,
      outputMessageIds: [assistant.id],
      modelId: 'model-1',
    }
    await storage.save(snapshot({
      revision: 0,
      messages: [user, assistant],
      turn: completedTurn,
      updatedAt: 32,
    }), null)

    const result = readHbsHarnessCoreSessionHistory({
      sessionId: 'core-read-session',
      turnId: completedTurn.id,
    })
    expect(readHbsHarnessCoreTurnHistoryCommit({ sessionId: 'core-read-session', turnId: completedTurn.id,
      inputMessageId: user.id, assistantMessageId: assistant.id, expectedStatus: 'completed' }).messagePage)
      .toEqual(result.messagePage)
    const projected = result.messages.find((message) => message.id === assistant.id)
    expect(JSON.parse(projected?.metadata ?? '{}')).toEqual({
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_environment_invalid',
      },
      requestId: 'request-provider-meta',
      userMessageId: user.id,
    })
    expect(result.messagePage.messages.at(-1)?.metadata).toBe(projected?.metadata)
    expect(JSON.stringify(result.messages)).not.toContain('harnessCoreMessageV1')
    expect(JSON.stringify(result.messages)).not.toContain(
      HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY,
    )
    expect(JSON.stringify(result.messages)).not.toContain('must-not-cross')
    expect(JSON.stringify(result.messages)).not.toContain('core-secret')
    expect(JSON.stringify(result.messages)).not.toContain('host-secret')
    expect(JSON.stringify(result.messages)).not.toContain('not-admitted')

    const rendererPage = projectRendererMessagePage('core-read-session', result.messagePage)
    const rendererAssistant = rendererPage.messages.find((message) => message.id === assistant.id)
    expect(rendererAssistant?.meta?.providerStats).toMatchObject({
      source: 'hbs_core_tool_surface',
      toolSurfaceStatus: 'model_only',
      reasonCode: 'hbs_permission_turn_environment_invalid',
    })
    expect(JSON.stringify(rendererPage)).not.toContain('harnessCoreMessageV1')
    expect(JSON.stringify(rendererPage)).not.toContain(
      HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY,
    )
    expect(JSON.stringify(rendererPage)).not.toContain('core-secret')
  })

  it('requires an enclosing transaction and rejects every non-Core owner', () => {
    createSession({
      id: 'legacy-session',
      title: 'Legacy',
      createdAt: 1,
      updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'legacy',
    })

    expect(() => readHbsHarnessCoreSessionHistoryInDatabase(getDb(), {
      sessionId: 'legacy-session',
    })).toThrow('hbs_harness_core_history_read_transaction_required')
    expect(() => readHbsHarnessCoreSessionHistory({
      sessionId: 'legacy-session',
    })).toThrow('harness_session_transcript_owner_mismatch:core_v1:legacy')
  })

  it.each(['explicit id', 'legacy output'] as const)('projects a failed Core turn by %s without exposing envelopes', async (assistantIdentity) => {
    createSession({
      id: 'core-read-session',
      title: '新对话',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const user = textMessage('user-failed', 'user', 'Find the lift.', 20)
    const assistantMetadata = createHbsHarnessCoreAssistantMetadata({
      requestId: 'request-failed',
      userMessageId: 'user-failed',
      modelId: 'model-1',
    })
    const recoveryPolicy = createRuntimeRecoveryPolicy({
      code: 'provider_unavailable',
      kind: 'model_unavailable',
      scope: 'model',
      severity: 'error',
      retryable: true,
      action: 'retry_later',
      title: 'Provider unavailable',
      summary: 'The provider is temporarily unavailable.',
      modelInstruction: 'Retry later.',
    })
    const assistant: HarnessMessage = {
      ...textMessage('assistant-failed', 'assistant', '', 21),
      modelMetadata: [{
        kind: 'hbs_provider_error',
        value: { recoveryPolicy: recoveryPolicy as unknown as JsonObject },
      }],
      metadata: { ...assistantMetadata, incomplete: true },
    }
    const precedingOutput = textMessage('assistant-before-failure', 'assistant', 'Partial output.', 20)
    const failedTurn: HarnessTurnSnapshot = {
      id: 'turn-failed',
      status: 'failed',
      startedAt: 20,
      completedAt: 22,
      inputMessageId: 'user-failed',
      ...(assistantIdentity === 'explicit id' ? { assistantMessageId: 'assistant-failed', assistantMetadata } : {}),
      outputMessageIds: [precedingOutput.id, 'assistant-failed'],
      modelId: 'model-1',
      error: {
        code: 'provider_unavailable',
        message: 'Provider request failed.',
      },
    }
    await storage.save(snapshot({
      revision: 0,
      messages: [user, precedingOutput, assistant],
      turn: failedTurn,
      updatedAt: 22,
    }), null)

    const result = readHbsHarnessCoreSessionHistory({
      sessionId: 'core-read-session',
      turnId: 'turn-failed',
    })
    const failedAssistant = result.messages.find((message) => message.id === 'assistant-failed')
    expect(JSON.parse(failedAssistant?.metadata ?? '{}')).toMatchObject({
      requestId: 'request-failed',
      userMessageId: 'user-failed',
      turnError: {
        source: 'bridge',
        code: 'provider_unavailable',
        message: 'Provider request failed.',
        occurredAt: 22,
        recoveryPolicy,
      },
    })
    expect(result.messagePage.messages.at(-1)?.metadata).toBe(failedAssistant?.metadata)
    expect(JSON.stringify(result)).not.toContain('hbs_provider_error')
    expect(JSON.stringify(result)).not.toContain('harnessCoreMessageV1')

    const paged = getDb().transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), {
        sessionId: 'core-read-session',
        limit: 1,
      })
    ))()
    expect(JSON.parse(paged.messages[0]?.metadata ?? '{}')).toMatchObject({
      turnError: {
        code: 'provider_unavailable',
        message: 'Provider request failed.',
        recoveryPolicy,
      },
    })
    expect(JSON.stringify(paged)).not.toContain('hbs_provider_error')
    const earlierPage = getDb().transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), {
      sessionId: 'core-read-session', beforeMessageId: assistant.id, limit: 1,
    }))()
    expect(earlierPage.messages.map((message) => message.id)).toEqual([precedingOutput.id])
    expect(JSON.parse(earlierPage.messages[0]?.metadata ?? '{}')).not.toHaveProperty('turnError')
  })

  it('reloads a failed terminal metadata resolver through the same paged error projection as full history', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Terminal metadata failure',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const runtime = createHarnessCore({
      storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
      tools: [],
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'answer retained after metadata failure' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const events = []
    for await (const event of runtime.runTurn({
      sessionId: 'core-read-session',
      turnId: 'metadata-failed-turn',
      inputMessageId: 'metadata-failed-user',
      assistantMessageId: 'metadata-failed-assistant',
      message: [{ type: 'text', text: 'Answer the question.' }],
      assistantMetadata: createHbsHarnessCoreAssistantMetadata({
        requestId: 'metadata-failed-request',
        userMessageId: 'metadata-failed-user',
        modelId: 'model-1',
      }),
      resolveTerminalAssistantMetadata() { throw new Error('terminal metadata unavailable') },
    })) events.push(event)

    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', message: 'terminal metadata unavailable' })
    expect(events.at(-1)).toHaveProperty('code', 'terminal_assistant_metadata_failed')
    await closeDatabase()
    const full = readHbsHarnessCoreSessionHistory({ sessionId: 'core-read-session' })
    const expected = full.messages.find((message) => message.id === 'metadata-failed-assistant')
    expect(expected).toMatchObject({
      content: 'answer retained after metadata failure',
      isComplete: 1,
    })
    expect(JSON.parse(expected?.metadata ?? '{}')).toMatchObject({
      requestId: 'metadata-failed-request',
      turnError: { code: 'terminal_assistant_metadata_failed', message: 'terminal metadata unavailable' },
    })

    const database = getDb()
    const page = database.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(
      database,
      { sessionId: 'core-read-session', limit: 1 },
    ))()
    expect(page.messages).toEqual([expected])
    expect(projectRendererMessagePage('core-read-session', page).messages[0]?.meta?.turnError)
      .toMatchObject({ code: 'terminal_assistant_metadata_failed', message: 'terminal metadata unavailable' })
  })

  it('reads a 741-turn transcript as bounded 64-message SQL windows', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Large transcript',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const messages: HarnessMessage[] = []
    const turns: HarnessTurnSnapshot[] = []
    for (let turnNumber = 1; turnNumber <= 741; turnNumber += 1) {
      const user = textMessage(
        `user-${turnNumber}`,
        'user',
        `question ${turnNumber}`,
        turnNumber * 2,
      )
      const assistant = textMessage(
        `assistant-${turnNumber}`,
        'assistant',
        `answer ${turnNumber}`,
        turnNumber * 2 + 1,
      )
      messages.push(user, assistant)
      turns.push({
        id: `turn-${turnNumber}`,
        status: 'completed',
        startedAt: user.createdAt,
        completedAt: assistant.createdAt,
        inputMessageId: user.id,
        assistantMessageId: assistant.id,
        outputMessageIds: [assistant.id],
      })
    }
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save({
      schemaVersion: 1,
      id: 'core-read-session',
      revision: 0,
      createdAt: 1,
      updatedAt: 1_500,
      messages,
      turns,
      contextCheckpoints: [],
    }, null)

    const database = getDb()
    const prepare = vi.spyOn(database, 'prepare')
    const latest = database.transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId: 'core-read-session',
        limit: 64,
      })
    ))()
    const preparedSql = prepare.mock.calls.map(([sql]) => String(sql).replace(/\s+/gu, ' '))
    prepare.mockRestore()

    expect(latest.messages).toHaveLength(64)
    expect(latest.messages[0]).toMatchObject({ id: 'user-710', historySequence: 1_419 })
    expect(latest.messages.at(-1)).toMatchObject({ id: 'assistant-741', historySequence: 1_482 })
    expect(latest.hasMore).toBe(true)
    expect(preparedSql.length).toBeLessThanOrEqual(24)
    expect(preparedSql.filter((sql) => (
      sql.includes('FROM messages') && sql.includes('ORDER BY history_sequence ASC')
    )).every((sql) => sql.includes('history_sequence >= ?'))).toBe(true)
    expect(preparedSql.some((sql) => (
      sql.includes('FROM hbs_harness_core_turns')
      && sql.includes('ORDER BY turn_ordinal ASC')
    ))).toBe(false)

    const lifecyclePrepare = vi.spyOn(database, 'prepare')
    // The owning input and terminal need not be present in the latest window.
    const commit = readHbsHarnessCoreTurnHistoryCommit({
      sessionId: 'core-read-session', turnId: 'turn-1',
      inputMessageId: 'user-1', assistantMessageId: 'assistant-1', expectedStatus: 'completed',
    })
    const lifecycleSql = lifecyclePrepare.mock.calls.map(([sql]) => String(sql).replace(/\s+/gu, ' '))
    lifecyclePrepare.mockRestore()
    expect(commit.messagePage).toEqual(latest)
    expect(commit).toMatchObject({ sessionId: 'core-read-session', messageCount: 1482,
      historyRevision: latest.historyRevision, session: { id: 'core-read-session', messageCount: 1482 } })
    expect(lifecycleSql.filter(sql => sql.includes('FROM messages') && sql.includes('ORDER BY history_sequence ASC'))
      .every(sql => sql.includes('history_sequence >= ?') || sql.includes('id IN ('))).toBe(true)
    expect(lifecycleSql.some(sql => sql.includes('FROM hbs_harness_core_turns') && sql.includes('ORDER BY turn_ordinal ASC'))).toBe(false)

    const olderPrepare = vi.spyOn(database, 'prepare')
    const older = database.transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId: 'core-read-session',
        limit: 64,
        beforeMessageId: 'user-710',
      })
    ))()
    const olderPreparedSql = olderPrepare.mock.calls.map(([sql]) => String(sql).replace(/\s+/gu, ' '))
    olderPrepare.mockRestore()
    expect(older.messages).toHaveLength(64)
    expect(older.messages[0]).toMatchObject({ id: 'user-678', historySequence: 1_355 })
    expect(older.messages.at(-1)).toMatchObject({ id: 'assistant-709', historySequence: 1_418 })
    expect(older.hasMore).toBe(true)
    expect(olderPreparedSql.filter((sql) => (
      sql.includes('SELECT history_sequence AS historySequence')
      && sql.includes('FROM messages')
      && sql.includes('WHERE session_id = ? AND id = ?')
    ))).toHaveLength(1)
  })

  it('includes hidden tool rows only inside the selected page range', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Tool page',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const user = textMessage('user-tool', 'user', 'Look it up.', 1)
    const toolCall: HarnessMessage = {
      ...textMessage('assistant-tool-call', 'assistant', '', 2),
      toolCalls: [{
        id: 'call-1',
        name: 'lookup',
        arguments: { query: 'HBS' },
        argumentsJson: '{"query":"HBS"}',
      }],
    }
    const toolResult: HarnessMessage = {
      ...textMessage('tool-result', 'tool', 'Found it.', 3),
      toolResult: {
        callId: 'call-1',
        toolName: 'lookup',
        status: 'completed',
        isError: false,
      },
    }
    const answer = textMessage('assistant-answer', 'assistant', 'Done.', 4)
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(snapshot({
      revision: 0,
      messages: [user, toolCall, toolResult, answer],
      updatedAt: 15,
      turn: {
        id: 'turn-tool',
        status: 'completed',
        startedAt: 1,
        completedAt: 5,
        inputMessageId: user.id,
        assistantMessageId: answer.id,
        outputMessageIds: [toolCall.id, toolResult.id, answer.id],
      },
    }), null)

    const page = getDb().transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), {
        sessionId: 'core-read-session',
        limit: 1,
        beforeMessageId: answer.id,
      })
    ))()
    expect(page.messages.map((message) => message.id)).toEqual([toolCall.id])
    expect(JSON.parse(page.messages[0]?.toolCalls ?? '[]')).toEqual([
      expect.objectContaining({
        id: 'call-1',
        status: 'completed',
        result: 'Found it.',
      }),
    ])
  })

  it('pairs async tool calls and results when a page boundary splits them within a turn', async () => {
    createSession({
      id: 'core-read-session',
      title: 'Async split page',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const user = textMessage('user-async', 'user', 'Clarify while working.', 1)
    const asyncCall: HarnessMessage = {
      ...textMessage('assistant-async-call', 'assistant', 'Asking first.', 2),
      toolCalls: [{
        id: 'call-async',
        name: 'request_user_input',
        arguments: {},
        argumentsJson: '{}',
        async: true,
      }],
    }
    const progressReply = textMessage('assistant-progress', 'assistant', 'Continuing research.', 3)
    const asyncResult: HarnessMessage = {
      ...textMessage('tool-async-result', 'tool', 'User answered A.', 4),
      toolResult: {
        callId: 'call-async',
        toolName: 'request_user_input',
        status: 'completed',
        isError: false,
      },
    }
    const finalAnswer = textMessage('assistant-final', 'assistant', 'Completed with A.', 5)
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storage.save(snapshot({
      revision: 0,
      messages: [user, asyncCall, progressReply, asyncResult, finalAnswer],
      updatedAt: 20,
      turn: {
        id: 'turn-async',
        status: 'completed',
        startedAt: 1,
        completedAt: 6,
        inputMessageId: user.id,
        assistantMessageId: finalAnswer.id,
        outputMessageIds: [asyncCall.id, progressReply.id, asyncResult.id, finalAnswer.id],
      },
    }), null)

    const earlierWindow = getDb().transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), {
        sessionId: 'core-read-session',
        limit: 2,
        afterMessageId: user.id,
      })
    ))()
    expect(earlierWindow.messages.map((message) => message.id)).toEqual([asyncCall.id, progressReply.id])
    expect(JSON.parse(earlierWindow.messages[0]?.toolCalls ?? '[]')).toEqual([
      expect.objectContaining({
        id: 'call-async',
        status: 'completed',
        result: 'User answered A.',
      }),
    ])

    const laterWindow = getDb().transaction(() => (
      readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), {
        sessionId: 'core-read-session',
        limit: 2,
        afterMessageId: asyncCall.id,
      })
    ))()
    expect(laterWindow.messages.map((message) => message.id)).toEqual([progressReply.id, finalAnswer.id])
  })

  it.each(['completed', 'failed', 'cancelled'] as const)('publishes the same %s lifecycle page and safe metadata after admission', async (status) => {
    createSession({ id: 'core-read-session', title: 'Lifecycle', createdAt: 1, updatedAt: 1,
      metadata: { rendererOwned: 'keep', providerRuntimeStateV1: { secret: 'main-only' } },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const user = textMessage('lifecycle-user', 'user', 'Retain this question.', 10)
    const running: HarnessTurnSnapshot = { id: 'lifecycle-turn', status: 'running', startedAt: 10,
      inputMessageId: user.id, assistantMessageId: 'lifecycle-answer', outputMessageIds: [] }
    await storage.save(snapshot({ revision: 0, messages: [user], turn: running, updatedAt: 10 }), null)
    const input = { sessionId: 'core-read-session', turnId: running.id,
      inputMessageId: user.id, assistantMessageId: 'lifecycle-answer' }
    const admission = readHbsHarnessCoreTurnHistoryCommit({ ...input, expectedStatus: 'running' })
    expect(admission.messagePage.messages.map(message => message.id)).toEqual([user.id])
    expect(admission.session.metadata).toEqual({ rendererOwned: 'keep' })
    expect(() => readHbsHarnessCoreTurnHistoryCommit({ ...input, expectedStatus: status }))
      .toThrow('hbs_harness_core_turn_settlement_mismatch')

    const assistant = textMessage('lifecycle-answer', 'assistant', status === 'completed' ? 'Done.' : 'Partial output.', 11)
    const terminal: HarnessTurnSnapshot = { ...running, status, completedAt: 12, outputMessageIds: [assistant.id],
      ...(status === 'failed' ? { error: { code: 'local_failure', message: 'A real tool failure.' } } : {}) }
    await storage.save(snapshot({ revision: 1, messages: [user, assistant], turn: terminal, updatedAt: 12 }), 0)
    const expected = readHbsHarnessCoreSessionHistory({ sessionId: input.sessionId, turnId: input.turnId })
    const commit = readHbsHarnessCoreTurnHistoryCommit({ ...input, expectedStatus: status })
    expect(commit).toEqual({ sessionId: input.sessionId, session: expected.session,
      messagePage: expected.messagePage, messageCount: expected.messageCount, historyRevision: expected.historyRevision })
    expect(JSON.stringify(commit)).not.toContain('main-only')
    expect(() => readHbsHarnessCoreTurnHistoryCommit({ ...input, expectedStatus: 'running' }))
      .toThrow('hbs_harness_core_turn_settlement_mismatch')
  })

  it('rejects mismatched turn identities, missing terminal ownership and incomplete target projections', async () => {
    createSession({ id: 'core-read-session', title: 'Lifecycle', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const user = textMessage('owned-user', 'user', 'Question.', 10)
    const assistant = textMessage('owned-answer', 'assistant', 'Answer.', 11)
    const turn: HarnessTurnSnapshot = { id: 'owned-turn', status: 'completed', startedAt: 10, completedAt: 12,
      inputMessageId: user.id, assistantMessageId: assistant.id, outputMessageIds: [assistant.id] }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot({ revision: 0, messages: [user, assistant], turn, updatedAt: 12 }), null)
    const input = { sessionId: 'core-read-session', turnId: turn.id, inputMessageId: user.id,
      assistantMessageId: assistant.id, expectedStatus: 'completed' as const }
    for (const wrong of [{ turnId: 'missing' }, { inputMessageId: assistant.id }, { assistantMessageId: user.id }]) {
      expect(() => readHbsHarnessCoreTurnHistoryCommit({ ...input, ...wrong })).toThrow('hbs_harness_core_turn_settlement_mismatch')
    }
    const database = getDb()
    database.prepare('UPDATE messages SET is_complete = 0 WHERE session_id = ? AND id = ?').run(input.sessionId, user.id)
    expect(() => readHbsHarnessCoreTurnHistoryCommit(input)).toThrow('hbs_harness_core_user_projection_missing')
    database.prepare('UPDATE messages SET is_complete = 1 WHERE session_id = ? AND id = ?').run(input.sessionId, user.id)
    database.prepare('UPDATE messages SET is_complete = 0 WHERE session_id = ? AND id = ?').run(input.sessionId, assistant.id)
    expect(() => readHbsHarnessCoreTurnHistoryCommit(input)).toThrow('hbs_harness_core_assistant_projection_missing')
    database.prepare('UPDATE messages SET is_complete = 1 WHERE session_id = ? AND id = ?').run(input.sessionId, assistant.id)
    database.prepare('UPDATE sessions SET message_count = message_count + 1 WHERE id = ?').run(input.sessionId)
    expect(() => readHbsHarnessCoreTurnHistoryCommit(input)).toThrow('hbs_harness_core_session_message_count_mismatch')
    database.prepare('UPDATE sessions SET message_count = message_count - 1 WHERE id = ?').run(input.sessionId)
    database.prepare('DELETE FROM hbs_harness_core_turn_outputs WHERE session_id = ? AND turn_id = ?').run(input.sessionId, turn.id)
    expect(() => readHbsHarnessCoreTurnHistoryCommit(input)).toThrow('hbs_harness_core_assistant_projection_missing')
  })

  it('validates a terminal assistant by identity while projecting its related tool result from the page range', async () => {
    createSession({ id: 'core-read-session', title: 'Cancelled tool', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const user = textMessage('cancelled-user', 'user', 'Read a file.', 10)
    const assistant: HarnessMessage = { ...textMessage('cancelled-assistant', 'assistant', 'Reading.', 11),
      toolCalls: [{ id: 'cancelled-call', name: 'read', arguments: { path: 'fixture.txt' }, argumentsJson: '{"path":"fixture.txt"}' }] }
    const result: HarnessMessage = { ...textMessage('cancelled-result', 'tool', 'Retained file result.', 12),
      toolResult: { callId: 'cancelled-call', toolName: 'read', status: 'completed', isError: false } }
    const turn: HarnessTurnSnapshot = { id: 'cancelled-turn', status: 'cancelled', startedAt: 10, completedAt: 13,
      inputMessageId: user.id, assistantMessageId: assistant.id, outputMessageIds: [assistant.id, result.id] }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot({ revision: 0,
      messages: [user, assistant, result], turn, updatedAt: 13 }), null)
    expect(readHbsHarnessCoreInterruptedContinuation('core-read-session', assistant.id)).toEqual({
      turnId: turn.id, userMessageId: user.id, content: 'Read a file.', hasCompletedToolSteps: true,
    })
    expect(readHbsHarnessCoreInterruptedContinuation('core-read-session', result.id)).toBeNull()
    const full = readHbsHarnessCoreSessionHistory({ sessionId: 'core-read-session', turnId: turn.id })
    const commit = readHbsHarnessCoreTurnHistoryCommit({ sessionId: 'core-read-session', turnId: turn.id,
      inputMessageId: user.id, assistantMessageId: assistant.id, expectedStatus: 'cancelled' })
    expect(commit.messagePage).toEqual(full.messagePage)
    expect(JSON.parse(commit.messagePage.messages.find(message => message.id === assistant.id)!.toolCalls!))
      .toMatchObject([{ id: 'cancelled-call', status: 'completed', result: 'Retained file result.' }])
  })

  it('hydrates Text-CAS-packed user prompts when resolving sampling retries and interrupted continuations', async () => {
    const sessionId = 'core-read-session'
    createSession({
      id: sessionId,
      title: 'Text CAS continuation',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const longPrompt = 'Long localization prompt with detailed instructions. '.repeat(20)
    const user = textMessage('cas-user', 'user', longPrompt, 10)
    const assistant: HarnessMessage = {
      ...textMessage('cas-assistant', 'assistant', '', 11),
      outcome: {
        status: 'incomplete',
        reason: 'provider_activity_interrupted',
        message: '[google_http_429] Resource exhausted',
        retryable: true,
      },
    }
    const turn: HarnessTurnSnapshot = {
      id: 'cas-turn',
      status: 'completed',
      startedAt: 10,
      completedAt: 12,
      inputMessageId: user.id,
      assistantMessageId: assistant.id,
      outputMessageIds: [assistant.id],
      outcome: assistant.outcome,
      samplingCheckpoint: {
        requestId: 'cas-turn:request:1:1',
        messageIds: [user.id],
        contextCheckpointIds: [],
        modelTurn: 1,
        attempt: 1,
      },
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot({
      revision: 0,
      messages: [user, assistant],
      turn,
      updatedAt: 12,
    }), null)
    const rawUser = getDb().prepare('SELECT content, metadata FROM messages WHERE session_id = ? AND id = ?')
      .get(sessionId, user.id) as { content: string; metadata: string }
    expect(rawUser.content).toBe('')
    expect(rawUser.metadata).toContain('hbsStoredTextSlotsV1')
    expect(readHbsHarnessCoreSamplingRetry(sessionId, assistant.id)).toEqual({
      requestId: 'cas-turn:request:1:1',
      userMessageId: user.id,
      content: longPrompt,
    })
    expect(readHbsHarnessCoreInterruptedContinuation(sessionId, assistant.id)).toEqual({
      turnId: turn.id,
      userMessageId: user.id,
      content: longPrompt,
      hasCompletedToolSteps: false,
    })
    expect(readHbsHarnessCoreRetryableContinuation(sessionId, user.id)).toMatchObject({
      turnId: turn.id,
      assistantMessageId: assistant.id,
      userMessageId: user.id,
      content: longPrompt,
      retryable: true,
      requestId: 'cas-turn:request:1:1',
    })
  })
})

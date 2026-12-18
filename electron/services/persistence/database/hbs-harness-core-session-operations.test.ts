// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  decodeHarnessSessionSnapshot,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getSessionById,
  getSessionHistoryRevision,
} from './app-database'
import { CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE } from './context-compaction-schema'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import {
  editHbsHarnessCoreSessionUserMessageAndTruncate,
  truncateHbsHarnessCoreSessionMessagesFrom,
} from './hbs-harness-core-history-operations'
import {
  CHAT_CALLER_TOOL_SELECTION_METADATA_KEY,
  createHbsHarnessCoreAssistantMetadata,
  createHbsHarnessCoreUserMetadata,
} from './hbs-harness-core-presentation'
import { createHbsHarnessCoreSessionBranchThrough } from './hbs-harness-core-session-branch'
import {
  readHbsHarnessCoreSessionHistory,
  readHbsHarnessCoreSessionMessagePageInDatabase,
} from './hbs-harness-core-session-history-read'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
} from './hbs-harness-core-session-profile'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE } from './hbs-harness-storage-schema'
import {
  garbageCollectUnreachableSessionHistoryRollouts,
  getSessionHistoryLineageHead,
} from './session-history-lineage'
import { SESSION_HISTORY_ROLLOUTS_TABLE } from './session-history-lineage-schema'
import { beginSessionHistoryRewind, undoSessionHistoryRewind } from './session-history-rewind'
import { ensureWorkbenchSchema } from './workbench-schema'
import { projectRendererMessagePage } from '../renderer-message-page-read-model'
import { readRendererToolResultTextInDatabase } from '../renderer-tool-result-readback'
import { searchSessionText } from '../session-discovery'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'

function text(value: string) {
  return Object.freeze({ type: 'text' as const, text: value })
}

function createStorage(): HbsHarnessStorage {
  return new HbsHarnessStorage({ resolveDatabase: getDb })
}

describe('HBS Harness Core history operations', () => {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-history-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  function userMessage(id: string, modelContent: string, displayContent: string): HarnessMessage {
    return {
      id,
      role: 'user',
      content: [text(modelContent)],
      createdAt: 10,
      metadata: createHbsHarnessCoreUserMetadata({ displayContent, userMessageId: id }),
    }
  }

  async function seedCoreSession(sessionId: string, user: HarnessMessage): Promise<HarnessSessionSnapshot> {
    createSession({
      id: sessionId,
      title: sessionId,
      createdAt: 10,
      updatedAt: 10,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const assistant: HarnessMessage = { id: `${sessionId}-assistant`, role: 'assistant', content: [text('answer')], createdAt: 11 }
    const turn: HarnessTurnSnapshot = {
      id: `${sessionId}-turn`,
      status: 'completed',
      startedAt: 10,
      completedAt: 11,
      inputMessageId: user.id,
      assistantMessageId: assistant.id,
      outputMessageIds: [assistant.id],
      runtimeId: 'runtime-1',
    }
    const initial: HarnessSessionSnapshot = {
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 10,
      updatedAt: 11,
      messages: [user, assistant],
      turns: [turn],
      contextCheckpoints: [],
    }
    await createStorage().save(initial, null)
    return initial
  }

  async function withHistoryMutationLease<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
    if (!admission.ok) throw new Error('Expected history mutation admission.')
    try {
      return await operation()
    } finally {
      admission.lease.release()
    }
  }

  it('preserves authoritative model content on exact resend, replaces text on edit, and returns replay payload on regenerate', async () => {
    const resendUser = userMessage('user-1', '[quoted provider context]\nvisible', 'visible')
    const initial = await seedCoreSession('core-resend', resendUser)
    const resendResult = await withHistoryMutationLease('core-resend', () =>
      editHbsHarnessCoreSessionUserMessageAndTruncate({ sessionId: 'core-resend', messageId: resendUser.id, content: 'visible', timestamp: 20 }))
    expect(resendResult).toMatchObject({ sessionId: 'core-resend', messageCount: 1 })
    expect(await createStorage().load('core-resend')).toMatchObject({ revision: initial.revision + 1, turns: [], messages: [resendUser] })

    const editUser = userMessage('user-1', '[old quote]\nold display', 'old display')
    await seedCoreSession('core-edit', editUser)
    await withHistoryMutationLease('core-edit', () =>
      editHbsHarnessCoreSessionUserMessageAndTruncate({ sessionId: 'core-edit', messageId: editUser.id, content: 'edited display', timestamp: 20 }))
    expect((await createStorage().load('core-edit'))?.messages).toMatchObject([{
      id: editUser.id,
      role: 'user',
      content: [{ type: 'text', text: 'edited display' }],
      metadata: { hbsPresentationV1: { role: 'user', displayContent: 'edited display', userMessageId: editUser.id } },
    }])

    const regenUser = userMessage('user-1', '[quoted provider context]\nvisible', 'visible')
    const regenInitial = await seedCoreSession('core-regenerate', regenUser)
    const regenResult = await withHistoryMutationLease('core-regenerate', () =>
      truncateHbsHarnessCoreSessionMessagesFrom({ sessionId: 'core-regenerate', messageId: regenInitial.messages[1]!.id, prepareReplayUser: true, timestamp: 20 }))
    expect(regenResult.replayUser).toEqual({
      id: regenUser.id,
      content: 'visible',
      modelContent: '[quoted provider context]\nvisible',
      attachments: null,
    })
    expect(await createStorage().load('core-regenerate')).toMatchObject({ messages: [regenUser], turns: [] })
  })

  it('keeps retained file and inline image attachment handles discoverable when editing a Core user message', async () => {
    const attachment = { type: 'file' as const, name: 'note.txt', mimeType: 'text/plain', content: Buffer.from('original attachment bytes').toString('base64') }
    const fileUser: HarnessMessage = {
      ...userMessage('file-user', 'old text', 'old text'),
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'old text', userMessageId: 'file-user', attachments: [attachment] }),
    }
    await seedCoreSession('core-edit-file', fileUser)
    const fileResult = await withHistoryMutationLease('core-edit-file', () =>
      editHbsHarnessCoreSessionUserMessageAndTruncate({ sessionId: 'core-edit-file', messageId: fileUser.id, content: '', timestamp: 20 }))
    expect(JSON.parse(fileResult.messagePage.messages[0].attachments!)).toEqual([attachment])
    const storedFile = await createStorage().load('core-edit-file')
    expect(JSON.stringify(storedFile?.messages[0].content)).toContain('hongbaoshu://attachment/')
    expect(JSON.stringify(storedFile?.messages[0].content)).not.toContain(attachment.content)

    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='
    const imageUser: HarnessMessage = {
      id: 'image-user',
      role: 'user',
      createdAt: 10,
      content: [
        text('old image prompt'),
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: pngBase64 }, name: 'ref.png', width: 1, height: 1 },
      ],
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'old image prompt', userMessageId: 'image-user' }),
    }
    await seedCoreSession('core-edit-image', imageUser)
    await withHistoryMutationLease('core-edit-image', () =>
      editHbsHarnessCoreSessionUserMessageAndTruncate({ sessionId: 'core-edit-image', messageId: imageUser.id, content: 'updated prompt', timestamp: 20 }))
    const storedImg = await createStorage().load('core-edit-image')
    expect(storedImg?.messages[0].content.some(part => part.type === 'image')).toBe(true)
    const textContent = storedImg?.messages[0].content.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? ''
    expect(textContent).toContain('updated prompt')
    expect(textContent).toMatch(/hongbaoshu:\/\/attachment\/image-[a-f0-9]{32}/u)
    expect(textContent).toContain('"name":"ref.png"')
  })
})

describe('Core-owned session branch persistence', () => {
  const SOURCE_SESSION_ID = 'core-branch-source'

  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-branch-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  function sourceSnapshot(tool = { name: 'lookup', result: 'lookup result' }): HarnessSessionSnapshot {
    return decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: SOURCE_SESSION_ID,
      revision: 0,
      createdAt: 1,
      updatedAt: 8,
      modelId: 'model-1',
      systemPrompt: 'Be precise.',
      messages: [
        { id: 'user-1', role: 'user', content: [text('first question')], createdAt: 1 },
        { id: 'assistant-1', role: 'assistant', content: [text('first answer')], createdAt: 2 },
        {
          id: 'user-2',
          role: 'user',
          content: [
            text('provider prompt with quoted model context'),
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' }, name: 'evidence.png' },
          ],
          createdAt: 3,
          metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'visible question', requestId: 'request-2', userMessageId: 'user-2' }),
        },
        { id: 'assistant-call-2', role: 'assistant', content: [], createdAt: 4, toolCalls: [{ id: 'call-2', name: tool.name, arguments: {}, argumentsJson: '{}' }] },
        { id: 'tool-2', role: 'tool', content: [text(tool.result)], createdAt: 5, toolResult: { callId: 'call-2', toolName: tool.name, status: 'completed', isError: false } },
        { id: 'assistant-2', role: 'assistant', content: [text('second answer')], createdAt: 6 },
        { id: 'user-3', role: 'user', content: [text('third question')], createdAt: 7 },
        { id: 'assistant-3', role: 'assistant', content: [text('third answer')], createdAt: 8 },
      ],
      turns: [
        { id: 'turn-1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'user-1', assistantMessageId: 'assistant-1', outputMessageIds: ['assistant-1'] },
        { id: 'turn-2', status: 'completed', startedAt: 3, completedAt: 6, inputMessageId: 'user-2', assistantMessageId: 'assistant-2', outputMessageIds: ['assistant-call-2', 'tool-2', 'assistant-2'] },
        { id: 'turn-3', status: 'completed', startedAt: 7, completedAt: 8, inputMessageId: 'user-3', assistantMessageId: 'assistant-3', outputMessageIds: ['assistant-3'] },
      ],
      contextCheckpoints: [
        { id: 'checkpoint-1', createdAt: 2, sourceMessageCount: 2, sourceMessageIds: ['user-1', 'assistant-1'], summary: [text('first summary')], estimatedTokensBefore: 20, estimatedTokensAfter: 5 },
        { id: 'checkpoint-2', createdAt: 6, sourceMessageCount: 6, sourceMessageIds: ['user-1', 'assistant-1', 'user-2', 'assistant-call-2', 'tool-2', 'assistant-2'], summary: [text('second summary')], estimatedTokensBefore: 60, estimatedTokensAfter: 12 },
      ],
      metadata: { coreInternal: 'source' },
    })
  }

  async function seedSource(tool?: { name: string; result: string }) {
    createSession({
      id: SOURCE_SESSION_ID,
      title: 'Source',
      createdAt: 1,
      updatedAt: 1,
      metadata: { sourceProduct: true },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const source = getSessionById(SOURCE_SESSION_ID)!
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ ...(source.metadata ?? {}), [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]: { schemaVersion: 1, roots: ['D:/workspace'] } }),
      SOURCE_SESSION_ID,
    )
    const snapshot = sourceSnapshot(tool)
    const storage = createStorage()
    await storage.save(snapshot, null)
    return Object.freeze({ snapshot, storage })
  }

  async function seedPlainSource(rounds: number, checkpoint = true, repeat = 60, sessionId = 'plain-source'): Promise<HarnessSessionSnapshot> {
    createSession({
      id: sessionId,
      title: 'Plain source',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const messages = Array.from({ length: rounds * 2 }, (_, index) => {
      const turn = Math.floor(index / 2)
      const user = index % 2 === 0
      const role = user ? 'user' : 'assistant'
      const content = `message ${index} ` + 'text is durable in the ancestor '.repeat(repeat)
      const identity = { requestId: `request-${turn}`, userMessageId: `user-${turn}` }
      return {
        id: `${role}-${turn}`,
        role,
        createdAt: index + 1,
        content: [text(content)],
        ...(!user ? { assistantParts: [text(content)] } : {}),
        metadata: user
          ? createHbsHarnessCoreUserMetadata({ ...identity, displayContent: content, quotes: [] })
          : {
              ...createHbsHarnessCoreAssistantMetadata({ ...identity, modelId: 'ordinary-model', providerMessageMetadata: { retryOf: 'historic-request' } }),
              [CHAT_CALLER_TOOL_SELECTION_METADATA_KEY]: { allowedTools: ['read_file'] },
            },
      }
    })
    const turns = Array.from({ length: rounds }, (_, index) => ({
      id: `turn-${index}`,
      status: 'completed',
      startedAt: index * 2 + 1,
      completedAt: index * 2 + 2,
      inputMessageId: `user-${index}`,
      assistantMessageId: `assistant-${index}`,
      outputMessageIds: [`assistant-${index}`],
    }))
    const snapshot = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 1,
      updatedAt: rounds * 2,
      messages,
      turns,
      contextCheckpoints: checkpoint
        ? [{ id: 'plain-checkpoint', createdAt: 16, sourceMessageCount: 16, sourceMessageIds: messages.slice(0, 16).map(m => m.id), summary: [text('first eight rounds summarized')], estimatedTokensBefore: 100, estimatedTokensAfter: 8 }]
        : [],
    })
    await createStorage().save(snapshot, null)
    return snapshot
  }

  it('atomically creates a revision-zero Core branch with shared lineage, search, exact projections, and ancestor tamper detection', async () => {
    const { snapshot, storage } = await seedSource()
    const sourceHead = getSessionHistoryLineageHead(getDb(), SOURCE_SESSION_ID)

    const result = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      throughMessageId: 'assistant-2',
      timestamp: 100,
      permissionModeSeed: 'request',
      targetSession: {
        id: 'core-branch-target',
        title: 'Deliberate branch title',
        createdAt: 100,
        updatedAt: 100,
        metadata: { rendererValue: 'kept', [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]: 'forged' },
      },
    })

    expect(result).toMatchObject({
      sessionId: 'core-branch-target',
      sourceSessionId: SOURCE_SESSION_ID,
      throughMessageId: 'assistant-2',
      messageCount: 5,
      historyRevision: 1,
      session: { id: 'core-branch-target', title: 'Deliberate branch title', messageCount: 5 },
    })
    expect(result.messagePage.messages.map((m) => m.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-call-2', 'assistant-2'])
    const database = getDb()
    expect(database.prepare('SELECT count(*), sum(length(content)), max(length(tool_calls)) FROM messages WHERE session_id = ?').raw().get(result.sessionId))
      .toEqual([6, 0, '[{}]'.length])

    const history = readHbsHarnessCoreSessionHistory({ sessionId: result.sessionId })
    const image = { type: 'image', name: 'evidence.png', mimeType: 'image/png' }
    expect(JSON.parse(history.messagePage.messages.find(r => r.id === 'user-2')!.attachments!)).toEqual([{ ...image, content: 'aGVsbG8=' }])
    expect(result.messagePage).toEqual({
      ...history.messagePage,
      messages: history.messagePage.messages.map(r => r.id === 'user-2'
        ? { ...r, attachments: JSON.stringify([{ ...image, imageReadbackDigest: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' }]) }
        : r),
    })

    const target = await storage.load('core-branch-target')
    expect(target).toMatchObject({ id: 'core-branch-target', revision: 0, createdAt: 100, updatedAt: 100, metadata: snapshot.metadata })
    expect(target?.messages).toEqual(snapshot.messages.slice(0, 6))
    expect(target?.turns.map((t) => t.id)).toEqual(['turn-1', 'turn-2'])
    expect(target?.contextCheckpoints.map((c) => c.id)).toEqual(['checkpoint-1'])
    expect(getMessages('core-branch-target')[2]).toMatchObject({ id: 'user-2', content: 'visible question', attachments: expect.stringContaining('evidence.png') })

    expect(getSessionById('core-branch-target')?.metadata).toMatchObject({
      rendererValue: 'kept',
      parentSessionId: SOURCE_SESSION_ID,
      branchedFromMessageId: 'assistant-2',
      [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]: { schemaVersion: 1, roots: ['D:/workspace'] },
      [HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]: { schemaVersion: 1, modeId: 'request' },
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
    })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(database, 'core-branch-target')).toBe('core_v1')
    expect(database.prepare(`SELECT revision, next_sequence AS nextSequence FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} WHERE session_id = ?`).get('core-branch-target'))
      .toEqual({ revision: 1, nextSequence: 7 })
    const targetHead = getSessionHistoryLineageHead(database, 'core-branch-target')
    expect(database.prepare(`
      SELECT history_base_rollout_id AS historyBaseRolloutId, operation_kind AS operationKind,
             boundary_message_id AS boundaryMessageId, origin_session_id AS originSessionId, origin_rollout_id AS originRolloutId
      FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?
    `).get(targetHead.rolloutId)).toEqual({
      historyBaseRolloutId: sourceHead.rolloutId,
      operationKind: 'branch_reference',
      boundaryMessageId: 'assistant-2',
      originSessionId: SOURCE_SESSION_ID,
      originRolloutId: sourceHead.rolloutId,
    })

    // Search uses visible display text only; cache hit stays identical until ancestor entry is tampered.
    const search = (q: string) => searchSessionText(database, { query: q, sessionIds: ['core-branch-target'] })
    expect(search('first question').hits).toEqual([{ sessionId: 'core-branch-target', messageId: 'user-1', excerpt: 'first question' }])
    expect(search('visible question').hits).toEqual([{ sessionId: 'core-branch-target', messageId: 'user-2', excerpt: 'visible question' }])
    expect(search('provider prompt').hits).toEqual([])
    expect(search('third question').hits).toEqual([])
    expect(await createStorage().load('core-branch-target')).toBe(target)
    expect(database.prepare("UPDATE session_history_entries SET payload_json = json_set(payload_json, '$.message.content', 'changed') WHERE rollout_id = ? AND message_id = 'user-2'").run(sourceHead.rolloutId).changes).toBe(1)
    await expect(createStorage().load('core-branch-target')).rejects.toThrow('diverges')
  })

  it('handles user boundaries, intermediate tool-turn expansion, and full head forks with failed turns and trailing checkpoints', async () => {
    const { snapshot, storage } = await seedSource()

    createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      throughMessageId: 'user-2',
      targetSession: { id: 'core-user-boundary-branch', title: 'User boundary', createdAt: 101, updatedAt: 101 },
    })
    const userBranch = await storage.load('core-user-boundary-branch')
    expect(userBranch?.messages.map((m) => m.id)).toEqual(['user-1', 'assistant-1', 'user-2'])
    expect(userBranch?.turns.map((t) => t.id)).toEqual(['turn-1'])

    const intermediate = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      throughMessageId: 'assistant-call-2',
      targetSession: { id: 'core-intermediate-assistant-branch', title: 'Complete tool turn', createdAt: 102, updatedAt: 102 },
    })
    expect(intermediate.throughMessageId).toBe('assistant-call-2')
    const intermediateTarget = await storage.load('core-intermediate-assistant-branch')
    expect(intermediateTarget?.messages.map((m) => m.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-call-2', 'tool-2', 'assistant-2'])
    expect(intermediateTarget?.turns.map((t) => t.id)).toEqual(['turn-1', 'turn-2'])

    await storage.save(decodeHarnessSessionSnapshot({
      ...snapshot,
      revision: 1,
      updatedAt: 10,
      messages: [
        ...snapshot.messages,
        { id: 'user-4', role: 'user', content: [text('retry this request')], createdAt: 9 },
        { id: 'assistant-4', role: 'assistant', content: [], createdAt: 10 },
      ],
      turns: [...snapshot.turns, {
        id: 'turn-4',
        status: 'failed',
        startedAt: 9,
        completedAt: 10,
        inputMessageId: 'user-4',
        assistantMessageId: 'assistant-4',
        outputMessageIds: ['assistant-4'],
        error: { code: 'provider_activity_interrupted', message: '[google_http_403] Permission denied' },
        samplingCheckpoint: { requestId: 'req-4', messageIds: [...snapshot.messages.map((m) => m.id), 'user-4'], contextCheckpointIds: ['checkpoint-2'], modelTurn: 1, attempt: 1 },
      }],
      contextCheckpoints: [...snapshot.contextCheckpoints, {
        id: 'checkpoint-tail',
        createdAt: 10,
        sourceMessageCount: 10,
        sourceMessageIds: [...snapshot.messages.map((m) => m.id), 'user-4', 'assistant-4'],
        summary: [text('manual compaction through assistant-4')],
        estimatedTokensBefore: 100,
        estimatedTokensAfter: 18,
      }],
    }), 0)

    const fullHead = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      targetSession: { id: 'core-full-head-branch', title: 'Full head fork', createdAt: 110, updatedAt: 110 },
    })
    expect(fullHead.throughMessageId).toBe('assistant-4')
    const fullTarget = await storage.load('core-full-head-branch')
    expect(fullTarget?.turns.map((t) => t.id)).toEqual(['turn-1', 'turn-2', 'turn-3', 'turn-4'])
    expect(fullTarget?.turns.at(-1)).toMatchObject({ id: 'turn-4', status: 'failed', samplingCheckpoint: { requestId: 'req-4' } })
    expect(fullTarget?.contextCheckpoints.map((c) => c.id)).toEqual(['checkpoint-1', 'checkpoint-2', 'checkpoint-tail'])
    expect(fullHead.messagePage.messages.at(-1)).toMatchObject({ id: 'assistant-4', metadata: expect.stringContaining('provider_activity_interrupted') })
  })

  it.each(['packed', 'inline'] as const)('retains branch row order and image ownership after reopening a %s source', async representation => {
    const { snapshot } = await seedSource()
    const database = getDb()
    const image = getMessages(SOURCE_SESSION_ID).find(r => r.id === 'user-2')!
    if (representation === 'inline') {
      database.transaction(() => {
        database.prepare('UPDATE messages SET attachments = ?, metadata = ? WHERE session_id = ? AND id = ?').run(image.attachments, image.metadata, SOURCE_SESSION_ID, image.id)
        database.prepare('DELETE FROM message_image_refs WHERE owner = ? AND slot_key = ?').run(SOURCE_SESSION_ID, image.id)
      })()
    }
    const targetId = 'mixed-projection-branch'
    const result = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      targetSession: { id: targetId, title: 'Mixed branch', createdAt: 100, updatedAt: 100 },
    })
    expect(result.messageCount).toBe(7)
    expect(database.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY rowid ASC').pluck().all(targetId))
      .toEqual(snapshot.messages.map(m => m.id))
    const imageRefs = (owner: string) => database.prepare('SELECT digest FROM message_image_refs WHERE owner = ? AND slot_key = ?').pluck().all(owner, image.id)
    const refsBeforeReopen = imageRefs(targetId)
    expect(refsBeforeReopen).toHaveLength(1)
    expect(imageRefs(SOURCE_SESSION_ID)).toEqual(representation === 'packed' ? refsBeforeReopen : [])
    expect(database.prepare('SELECT count(*) FROM session_image_blobs').pluck().get()).toBe(1)

    await closeDatabase()
    const reopened = await createStorage().load(targetId)
    expect(reopened?.messages).toEqual(snapshot.messages)
    expect(reopened?.contextCheckpoints).toEqual(snapshot.contextCheckpoints)
    expect(getDb().prepare('SELECT digest FROM message_image_refs WHERE owner = ? AND slot_key = ?').pluck().all(targetId, image.id)).toEqual(refsBeforeReopen)
  })

  it('uses sparse inherited text across nested branches, parent purge, backup, rewind, and checkpoint-free compatibility', async () => {
    const source = await seedPlainSource(40)
    const plainNoCp = await seedPlainSource(8, false, 2, 'plain-no-cp')
    const database = getDb()
    const makeBranch = (sourceSessionId: string, targetId: string) => createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId,
      targetSession: { id: targetId, title: 'Referenced branch', createdAt: 100, updatedAt: 100 },
    })
    const branch = makeBranch(source.id, 'plain-child')
    const grandchild = makeBranch(branch.sessionId, 'plain-grandchild')
    const noCpChild = makeBranch(plainNoCp.id, 'plain-no-cp-child')

    for (const child of [branch, grandchild]) {
      expect(child.messageCount).toBe(80)
      expect(child.messagePage.hasMore).toBe(true)
      expect(child.messagePage.messages.at(-1)?.content).toEqual(getMessages(source.id).at(-1)?.content)
      expect(database.prepare('SELECT count(*), sum(length(content)) FROM messages WHERE session_id = ?').raw().get(child.sessionId)).toEqual([80, 0])
    }
    database.transaction(() => {
      database.prepare('DELETE FROM sessions WHERE id = ?').run(source.id)
      database.prepare('DELETE FROM sessions WHERE id = ?').run(branch.sessionId)
      garbageCollectUnreachableSessionHistoryRollouts(database)
    })()
    expect(getDb().pragma('foreign_key_check')).toEqual([])
    await closeDatabase()

    const afterReopen = getDb()
    expect((await createStorage().load(noCpChild.sessionId))?.messages).toEqual(plainNoCp.messages)

    const readPage = (limit: number, beforeMessageId?: string) => afterReopen.transaction(() =>
      readHbsHarnessCoreSessionMessagePageInDatabase(afterReopen, { sessionId: grandchild.sessionId, limit, beforeMessageId }))()
    const page = readPage(4)
    const older = readPage(4, page.messages[0]!.id)
    expect([...older.messages, ...page.messages].map(m => m.id)).toEqual(source.messages.slice(-8).map(m => m.id))
    expect(older.messages[0]!.content).toContain('message 72')
    expect(afterReopen.prepare('SELECT sum(length(content)) FROM messages WHERE session_id = ?').pluck().get(grandchild.sessionId)).toBe(0)

    const child = await createStorage().load(grandchild.sessionId)
    expect(child?.messages).toEqual(source.messages)
    expect(child?.contextCheckpoints).toEqual(source.contextCheckpoints)
    await createStorage().save(decodeHarnessSessionSnapshot({
      ...child,
      revision: 1,
      updatedAt: 101,
      messages: [...child!.messages, { id: 'local-question', role: 'user', createdAt: 101, content: [text('local question')] }],
    }), 0)
    const mixed = readPage(3)
    expect(mixed.messages.map(m => m.id)).toEqual(['user-39', 'assistant-39', 'local-question'])
    const mixedFork = makeBranch(grandchild.sessionId, 'plain-with-local-fork')
    expect(mixedFork.messageCount).toBe(81)
    expect(afterReopen.prepare(`SELECT sum(length(content)),
      count(DISTINCT json_extract(metadata, '$.hbsInheritedPlainMessageV1[0]'))
      FROM messages WHERE session_id = ?`).raw().get(mixedFork.sessionId)).toEqual([0, 2])

    const backupPath = path.join(storageRoot.value, 'backup.db')
    await afterReopen.backup(backupPath)
    const backup = new Database(backupPath)
    try {
      backup.pragma('foreign_keys = ON')
      ensureWorkbenchSchema(backup)
      expect(backup.pragma('foreign_key_check')).toEqual([])
      expect(backup.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(backup, { sessionId: grandchild.sessionId, limit: 3 }))()).toEqual(mixed)
    } finally {
      backup.close()
    }

    const inheritedRewind = beginSessionHistoryRewind({
      sessionId: grandchild.sessionId,
      userMessageId: 'user-20',
      requestId: 'rewind-inherited-user',
      expectedHistoryRevision: getSessionHistoryRevision(grandchild.sessionId),
    })
    expect(inheritedRewind.messageCount).toBe(40)
    expect(inheritedRewind.rewindStatus.pending?.draft.content).toContain('message 40')
    undoSessionHistoryRewind({
      sessionId: grandchild.sessionId,
      rewindId: inheritedRewind.rewindStatus.pending!.rewindId,
      expectedHistoryRevision: inheritedRewind.historyRevision,
    })
    expect(readPage(3)).toMatchObject({ messages: mixed.messages, hasMore: true })
    expect(afterReopen.pragma('foreign_key_check')).toEqual([])
  })

  it('forks a sealed mixed checkpoint with retained suffix and restores saved tool output after the source is gone', async () => {
    const output = 'persisted tool output\n'.repeat(5000)
    const { snapshot } = await seedSource({ name: 'exec_command', result: JSON.stringify({ data: { output }, ok: true }) })
    await closeDatabase()
    const database = getDb()
    const prepare = vi.spyOn(database, 'prepare')
    const child = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: snapshot.id,
      throughMessageId: 'assistant-3',
      targetSession: { id: 'sealed-mixed-branch', title: 'Mixed branch', createdAt: 100, updatedAt: 100 },
    })
    const fullBodyReads = prepare.mock.calls.filter(([sql]) => sql.includes('AS payloadJson') && sql.includes('WHERE rollout_id = ? AND entry_ordinal < ?'))
    prepare.mockRestore()
    expect(fullBodyReads).toHaveLength(0)
    expect(database.prepare('SELECT sum(length(content)) FROM messages WHERE session_id = ?').pluck().get(child.sessionId)).toBe(0)
    database.transaction(() => {
      database.prepare('DELETE FROM sessions WHERE id = ?').run(snapshot.id)
      garbageCollectUnreachableSessionHistoryRollouts(database)
    })()
    await closeDatabase()
    const reopened = getDb()
    const page = reopened.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(reopened, { sessionId: child.sessionId, deferLargeToolResults: true }))()
    const display = projectRendererMessagePage(child.sessionId, page, true)
    const locator = display.messages.find(m => m.id === 'assistant-call-2')?.toolCalls?.[0]?.resultReadback
    expect(locator?.sessionId).toBe(child.sessionId)
    expect(readRendererToolResultTextInDatabase(reopened, { ...locator, offset: 0 }).text).toBe(output.slice(0, 32768))
    expect(() => readRendererToolResultTextInDatabase(reopened, { ...locator, offset: 0, sessionId: snapshot.id })).toThrow('harness_session_transcript_owner_session_missing')
    expect((await createStorage().load(child.sessionId))?.messages).toEqual(snapshot.messages)
    expect(reopened.pragma('foreign_key_check')).toEqual([])
  })

  it('rolls back cleanly on Core state or projection copy failures and degrades tampered inherited pages', async () => {
    const { snapshot } = await seedSource()
    const database = getDb()
    database.exec(`
      CREATE TEMP TRIGGER reject_core_branch_state BEFORE INSERT ON ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
      WHEN NEW.session_id = 'core-branch-rollback' BEGIN SELECT RAISE(ABORT, 'forced Core branch failure'); END;
      CREATE TEMP TRIGGER skip_branch_projection_row BEFORE INSERT ON messages
      WHEN NEW.session_id = 'incomplete-projection-branch' AND NEW.id = 'assistant-1' BEGIN SELECT RAISE(IGNORE); END;
    `)
    expect(() => createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      throughMessageId: 'assistant-2',
      targetSession: { id: 'core-branch-rollback', title: 'Rollback', createdAt: 102, updatedAt: 102 },
    })).toThrow('forced Core branch failure')
    expect(getSessionById('core-branch-rollback')).toBeNull()
    for (const table of ['session_security_instances', CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE, HBS_HARNESS_CORE_SESSION_STATE_TABLE, 'session_history_heads']) {
      expect(database.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE session_id = ?`).get('core-branch-rollback'), table).toEqual({ count: 0 })
    }

    expect(() => createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: SOURCE_SESSION_ID,
      targetSession: { id: 'incomplete-projection-branch', title: 'Incomplete', createdAt: 100, updatedAt: 100 },
    })).toThrow('Harness Core branch source message projection is incomplete.')
    expect(getSessionById('incomplete-projection-branch')).toBeNull()
    expect((await createStorage().load(SOURCE_SESSION_ID))?.messages).toEqual(snapshot.messages)

    const plainSource = await seedPlainSource(8)
    database.exec(`
      CREATE TEMP TRIGGER skip_inherited_branch_row BEFORE INSERT ON messages
      WHEN NEW.session_id = 'rolled-back-reference' AND NEW.id = 'assistant-0' BEGIN SELECT RAISE(IGNORE); END;
    `)
    expect(() => createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: plainSource.id,
      targetSession: { id: 'rolled-back-reference', title: 'Rollback', createdAt: 101, updatedAt: 101 },
    })).toThrow('Harness Core branch source message projection is incomplete.')
    expect(getSessionById('rolled-back-reference')).toBeNull()

    const sourceHead = getSessionHistoryLineageHead(database, plainSource.id)
    const branch = createHbsHarnessCoreSessionBranchThrough({
      sourceSessionId: plainSource.id,
      targetSession: { id: 'verify-reference', title: 'Verify', createdAt: 101, updatedAt: 101 },
    })
    database.prepare("UPDATE session_history_entries SET payload_json = json_set(payload_json, '$.message.content', 'changed ancestor payload') WHERE rollout_id = ? AND entry_ordinal = 0")
      .run(sourceHead.rolloutId)
    const degradedPage = database.transaction(() => readHbsHarnessCoreSessionMessagePageInDatabase(database, {
      sessionId: branch.sessionId,
      beforeMessageId: 'user-1',
      limit: 2,
    }))()
    expect(degradedPage.messages).toHaveLength(2)
    expect(degradedPage.messages[0]).toMatchObject({ id: 'user-0', content: expect.stringContaining('已损坏或无法解析') })
    expect(degradedPage.messages[1]).toMatchObject({ id: 'assistant-0', content: expect.stringContaining('message 1') })
    await expect(createStorage().load(branch.sessionId)).rejects.toThrow(/Stored inherited message is invalid|session_text_slot_invalid/u)
  })
})

// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect } from 'vitest'

import type {
  HarnessMessage,
  HarnessSessionSnapshot,
  HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'

import {
  tryAcquireMainSessionOperation,
  type MainSessionOperationOwner,
} from '../../../session-operations/main-session-operation-admission'
import { closeDatabase, createSession, getDb, getSessionById } from '../app-database'
import { CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE } from '../context-compaction-schema'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../hbs-harness-core-session-profile'
import { HbsHarnessStorage, type HbsHarnessStorageOptions } from '../hbs-harness-storage'
import {
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from '../hbs-harness-storage-schema'
import { SESSION_HISTORY_ENTRIES_TABLE } from '../session-history-lineage-schema'

export function setupHarnessStorageTestLifecycle(
  storageRoot: { value: string },
  prefix = 'hbs-harness-storage-',
): void {
  beforeEach(() => {
    storageRoot.value = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  })

  afterEach(async () => {
    await closeDatabase()
    if (storageRoot.value) {
      fs.rmSync(storageRoot.value, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      storageRoot.value = ''
    }
  })
}

export function readSessionLedgerV0Sql(): string {
  return fs.readFileSync(path.join(__dirname, 'session-ledger-v0.sql'), 'utf8')
}

export function createOwnedSession(
  sessionId: string,
  owner: 'unassigned_v1' | 'legacy' | 'core_v1' = 'core_v1',
  title = sessionId,
): void {
  createSession({
    id: sessionId,
    title,
    createdAt: 1,
    updatedAt: 1,
    ...(owner === 'legacy'
      ? {}
      : { hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE }),
    harnessSessionTranscriptOwnerSeed: owner,
  })
}

export function createStorage(
  options: Omit<HbsHarnessStorageOptions, 'resolveDatabase'> = {},
): HbsHarnessStorage {
  return new HbsHarnessStorage({
    resolveDatabase: getDb,
    ...options,
  })
}

export function reserveSessionForSelectionAi(sessionId: string): void {
  const session = getSessionById(sessionId)
  if (!session) throw new Error(`Missing test session: ${sessionId}`)
  const updated = getDb().prepare(`
    UPDATE sessions SET metadata = ? WHERE id = ?
  `).run(JSON.stringify({
    ...(session.metadata ?? {}),
    [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: {},
  }), sessionId)
  if (updated.changes !== 1) throw new Error(`Failed to reserve test session: ${sessionId}`)
}

export function textMessage(
  id: string,
  role: HarnessMessage['role'],
  text: string,
  createdAt: number,
  extra: Partial<HarnessMessage> = {},
): HarnessMessage {
  return {
    id,
    role,
    content: [{ type: 'text', text }],
    createdAt,
    ...extra,
  }
}

export function runningTurn(outputMessageIds: readonly string[] = []): HarnessTurnSnapshot {
  return {
    id: 'turn-1',
    status: 'running',
    startedAt: 10,
    inputMessageId: 'user-1',
    outputMessageIds,
    runtimeId: 'runtime-1',
    modelId: 'model-1',
  }
}

export function snapshot(input: {
  sessionId?: string
  revision: number
  messages: readonly HarnessMessage[]
  turn?: HarnessTurnSnapshot
  turns?: readonly HarnessTurnSnapshot[]
  checkpoints?: HarnessSessionSnapshot['contextCheckpoints']
  createdAt?: number
  updatedAt?: number
}): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id: input.sessionId ?? 'core-session',
    revision: input.revision,
    createdAt: input.createdAt ?? 10,
    updatedAt: input.updatedAt ?? 10 + input.revision,
    modelId: 'model-1',
    systemPrompt: 'Be useful.',
    messages: input.messages,
    turns: input.turns ?? (input.turn ? [input.turn] : []),
    contextCheckpoints: input.checkpoints ?? [],
    metadata: { productNeutral: true },
  }
}

export function durableRows(sessionId: string) {
  const database = getDb()
  return {
    session: database.prepare(`
      SELECT id, updated_at AS updatedAt, message_count AS messageCount
      FROM sessions WHERE id = ?
    `).get(sessionId),
    state: database.prepare(`
      SELECT * FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?
    `).get(sessionId),
    messages: database.prepare(`
      SELECT id, role, content, history_sequence AS historySequence, metadata
      FROM messages WHERE session_id = ? ORDER BY history_sequence ASC
    `).all(sessionId),
    turns: database.prepare(`
      SELECT * FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
      WHERE session_id = ? ORDER BY turn_ordinal ASC
    `).all(sessionId),
    checkpoints: database.prepare(`
      SELECT * FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
      WHERE session_id = ? ORDER BY checkpoint_ordinal ASC
    `).all(sessionId),
    history: database.prepare(`
      SELECT revision, next_sequence AS nextSequence
      FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      WHERE session_id = ?
    `).get(sessionId),
    entries: database.prepare(`
      SELECT entries.entry_ordinal AS ordinal, entries.payload_json AS payloadJson
      FROM ${SESSION_HISTORY_ENTRIES_TABLE} AS entries
      INNER JOIN session_history_rollouts AS rollouts
        ON rollouts.rollout_id = entries.rollout_id
      WHERE rollouts.session_id = ?
      ORDER BY entries.entry_ordinal ASC
    `).all(sessionId),
  }
}

export function seedToolImageHistory(id: string) {
  createOwnedSession(id)
  const messages: HarnessMessage[] = [
    textMessage('u1', 'user', 'archived', 10),
    textMessage('a1', 'assistant', 'old answer', 11),
    textMessage('u2', 'user', '', 12, { content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }),
  ]
  const content = (index: number) => [
    { type: 'text' as const, text: `image ${index}` },
    {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        mediaType: 'image/png',
        data: Buffer.alloc(4096, index).toString('base64'),
      },
    },
  ]
  for (let index = 0; index < 8; index++) {
    const call = { id: `c${index}`, name: 'view_image', arguments: {}, argumentsJson: '{}' }
    messages.push(
      textMessage(`a-${index}`, 'assistant', '', 13 + index * 2, { toolCalls: [call] }),
      textMessage(`r-${index}`, 'tool', '', 14 + index * 2, {
        content: content(index),
        toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false },
      }),
    )
  }
  messages.push(textMessage('final', 'assistant', 'done', 30))
  const seed = snapshot({
    sessionId: id,
    revision: 0,
    updatedAt: 30,
    messages,
    turns: [
      { id: 't1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'], startedAt: 10, completedAt: 11 },
      { id: 't2', status: 'completed', inputMessageId: 'u2', assistantMessageId: 'final', outputMessageIds: messages.slice(3).map(m => m.id), startedAt: 12, completedAt: 30 },
    ],
    checkpoints: [{
      id: 'cp',
      sourceMessageCount: 2,
      sourceMessageIds: ['u1', 'a1'],
      createdAt: 11,
      summary: [{ type: 'text', text: 'summary' }],
      estimatedTokensBefore: 5,
      estimatedTokensAfter: 1,
    }],
  })
  return { seed, content, messages }
}

export async function withSessionOperationLease<T>(
  sessionId: string,
  owner: MainSessionOperationOwner,
  fn: () => Promise<T> | T,
): Promise<T> {
  const admission = tryAcquireMainSessionOperation({ sessionId, owner })
  expect(admission.ok).toBe(true)
  if (!admission.ok) throw new Error(`Expected ${owner} admission for ${sessionId}.`)
  try {
    return await fn()
  } finally {
    admission.lease.release()
  }
}

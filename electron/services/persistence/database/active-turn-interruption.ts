// SPDX-License-Identifier: MPL-2.0
/** Main-owned durable terminalization for an explicitly stopped chat turn. */

import type Database from 'better-sqlite3'
import type { ChatMessageToolCall } from '../../ai/types'
import type { ProviderHistorySegment } from '@shared/chat/workbenchMessageProtocol'
import {
  assertAssistantPartialTakeoverIsMonotonic,
  isJsonRecord as isRecord,
} from './assistant-partial-takeover-validation'
import { invalidateContextCompactionCheckpointsFromSequence } from './context-compaction-schema'

const INTERRUPTED_TOOL_RESULT = 'Tool execution was interrupted before completion.'

export interface ActiveTurnInterruptionInput {
  sessionId: string
  assistantMessageId: string
  requestId?: string
  userMessageId?: string
  content: string
  thinking?: string
  timestamp: number
  backendType?: string | null
  modelId?: string | null
  modelLabel?: string | null
  providerLabel?: string | null
  segments?: readonly ProviderHistorySegment[]
  toolCalls?: readonly ChatMessageToolCall[]
}

type ExistingAssistantRow = {
  id: string
  sessionId: string
  role: string
  content: string
  backendType: string | null
  modelId: string | null
  modelLabel: string | null
  providerLabel: string | null
  thinking: string | null
  timestamp: number
  historySequence: number
  isComplete: number
  agentName: string | null
  segments: string | null
  toolCalls: string | null
  attachments: string | null
  metadata: string | null
}

type SessionHistoryState = {
  revision: number
  nextSequence: number
}

type ActiveTurnInterruptionPorts<TResult> = Readonly<{
  synchronizeCompletedProjection: (
    database: Database.Database,
    sessionId: string,
  ) => unknown
  ensureHistoryState: (database: Database.Database, sessionId: string) => SessionHistoryState
  clearDurableProviderHistoryAuthority: (database: Database.Database, sessionId: string) => void
  bumpSessionHistoryRevision: (
    database: Database.Database,
    sessionId: string,
    nextSequence?: number,
  ) => void
  updateSessionMessageCount: (
    database: Database.Database,
    sessionId: string,
    timestamp: number,
  ) => number
  recordCompletedMessage: (
    database: Database.Database,
    sessionId: string,
    messageId: string,
  ) => void
  buildSessionHistoryMutationResult: (
    database: Database.Database,
    sessionId: string,
    messageCount: number,
  ) => TResult
}>

function parseRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>) }
      : {}
  } catch {
    return {}
  }
}

function projectionDiverged(): never {
  throw new Error('active_turn_interruption_projection_diverged')
}

function invalidInput(): never {
  throw new Error('active_turn_interruption_input_invalid')
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function cloneInputArray(value: readonly unknown[]): unknown[] {
  try {
    const serialized = JSON.stringify(value)
    const parsed = JSON.parse(serialized) as unknown
    if (!Array.isArray(parsed)) invalidInput()
    return parsed
  } catch (error) {
    if (error instanceof Error && error.message === 'active_turn_interruption_input_invalid') {
      throw error
    }
    return invalidInput()
  }
}

function normalizeObservedSegments(
  observed: readonly ProviderHistorySegment[] | undefined,
  content: string,
): ProviderHistorySegment[] {
  const segments = cloneInputArray(
    observed === undefined
      ? content
        ? [{ type: 'text', content }]
        : []
      : observed,
  )
  let projectedText = ''
  for (const candidate of segments) {
    if (!isRecord(candidate)) invalidInput()
    if (candidate.type === 'text') {
      if (typeof candidate.content !== 'string') invalidInput()
      projectedText += candidate.content
      continue
    }
    if (candidate.type !== 'tool' || typeof candidate.toolCallId !== 'string') invalidInput()
    if (!candidate.toolCallId.trim()) invalidInput()
    if (
      candidate.providerToolCallRef !== undefined
      && !isRecord(candidate.providerToolCallRef)
    ) invalidInput()
  }
  if (projectedText !== content) invalidInput()
  return segments as ProviderHistorySegment[]
}

function validateObservedToolCall(candidate: unknown): asserts candidate is ChatMessageToolCall {
  if (
    !isRecord(candidate)
    || typeof candidate.id !== 'string'
    || !candidate.id.trim()
    || typeof candidate.name !== 'string'
    || !candidate.name.trim()
    || !(isRecord(candidate.arguments) || candidate.arguments === null && typeof candidate.argumentsJson === 'string')
    || !['pending', 'running', 'completed', 'failed'].includes(String(candidate.status))
    || (candidate.argumentsJson !== undefined && typeof candidate.argumentsJson !== 'string')
    || (candidate.result !== undefined && typeof candidate.result !== 'string')
    || (candidate.providerName !== undefined && typeof candidate.providerName !== 'string')
    || (
      candidate.providerToolCallRef !== undefined
      && !isRecord(candidate.providerToolCallRef)
    )
    || (
      candidate.executionProvenance !== undefined
      && !isRecord(candidate.executionProvenance)
    )
  ) invalidInput()
}

function normalizeObservedToolCalls(
  observed: readonly ChatMessageToolCall[] | undefined,
): ChatMessageToolCall[] {
  const toolCalls = cloneInputArray(observed ?? [])
  const normalized: ChatMessageToolCall[] = []
  const identities = new Set<string>()
  for (const candidate of toolCalls) {
    validateObservedToolCall(candidate)
    const identity = `${candidate.id}\0${JSON.stringify(candidate.providerToolCallRef ?? null)}`
    if (identities.has(identity)) invalidInput()
    identities.add(identity)
    normalized.push(candidate)
  }
  return normalized.map((toolCall) => (
    toolCall.status === 'running' || toolCall.status === 'pending'
      ? {
          ...toolCall,
          status: 'failed',
          result: typeof toolCall.result === 'string' && toolCall.result
            ? toolCall.result
            : INTERRUPTED_TOOL_RESULT,
        }
      : toolCall
  ))
}

function normalizedOptionalIdentity(value: string | undefined, field: string): string | undefined {
  return value === undefined ? undefined : normalizedIdentity(value, field)
}

function normalizedRouteValue(value: unknown): string | null {
  if (value === null) return null
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > 512
    || value.includes('\0')
  ) invalidInput()
  return value
}

function authoritativeRouteValue(
  input: ActiveTurnInterruptionInput,
  key: 'backendType' | 'modelId' | 'modelLabel' | 'providerLabel',
): string | null {
  return hasOwn(input, key) ? normalizedRouteValue(input[key]) : null
}

function serializeProjection(value: readonly unknown[]): string | null {
  return value.length > 0 ? JSON.stringify(value) : null
}

function normalizedIdentity(value: string, field: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 512 || normalized.includes('\0')) {
    throw new Error(`active_turn_interruption_${field}_invalid`)
  }
  return normalized
}

export function hasDurableTurnInterruptionMarker(raw: string | null | undefined): boolean {
  const marker = parseRecord(raw).turnInterruption
  return Boolean(
    marker
    && typeof marker === 'object'
    && !Array.isArray(marker)
    && (marker as Record<string, unknown>).status === 'interrupted',
  )
}

/**
 * Closes only the exact assistant row allocated for the stopped active entry.
 * A completed row is immutable here: stop losing a race with normal completion
 * must not rewrite that completed turn, and a repeated stop is a no-op.
 */
export function terminalizeInterruptedAssistantTurnInDatabase<TResult>(
  database: Database.Database,
  input: ActiveTurnInterruptionInput,
  ports: ActiveTurnInterruptionPorts<TResult>,
): TResult | null {
  const sessionId = normalizedIdentity(input.sessionId, 'session_id')
  const assistantMessageId = normalizedIdentity(input.assistantMessageId, 'assistant_message_id')
  const timestamp = Number.isFinite(input.timestamp)
    ? Math.max(0, Math.floor(input.timestamp))
    : Date.now()

  return database.transaction(() => {
    // A completed canonical item always wins over a stale or corrupted live
    // overlay. Only a row that remains incomplete after this one-way rebuild
    // is eligible for first publication into the rollout.
    ports.synchronizeCompletedProjection(database, sessionId)
    const existing = database.prepare(`
      SELECT
        id,
        session_id AS sessionId,
        role,
        content,
        backend_type AS backendType,
        model_id AS modelId,
        model_label AS modelLabel,
        provider_label AS providerLabel,
        thinking,
        timestamp,
        history_sequence AS historySequence,
        is_complete AS isComplete,
        agent_name AS agentName,
        segments,
        tool_calls AS toolCalls,
        attachments,
        metadata
      FROM messages
      WHERE session_id = ? AND id = ?
      LIMIT 1
    `).get(sessionId, assistantMessageId) as ExistingAssistantRow | undefined
    if (existing && existing.role !== 'assistant') {
      throw new Error('active_turn_interruption_message_role_mismatch')
    }
    if (existing?.isComplete) {
      return null
    }

    if (typeof input.content !== 'string') invalidInput()
    if (input.thinking !== undefined && typeof input.thinking !== 'string') invalidInput()
    const requestId = normalizedOptionalIdentity(input.requestId, 'request_id')
    const userMessageId = normalizedOptionalIdentity(input.userMessageId, 'user_message_id')
    const content = input.content
    const thinking = input.thinking || null
    const route = {
      backendType: authoritativeRouteValue(input, 'backendType'),
      modelId: authoritativeRouteValue(input, 'modelId'),
      modelLabel: authoritativeRouteValue(input, 'modelLabel'),
      providerLabel: authoritativeRouteValue(input, 'providerLabel'),
    }
    const observedSegments = normalizeObservedSegments(input.segments, content)
    const observedToolCalls = normalizeObservedToolCalls(input.toolCalls)
    const metadata = {
      turnInterruption: {
        status: 'interrupted',
        reason: 'user_stopped',
        assistantMessageId,
        ...(requestId ? { requestId } : {}),
        ...(userMessageId ? { userMessageId } : {}),
      },
    }
    const segments = serializeProjection(observedSegments)
    const toolCalls = serializeProjection(observedToolCalls)
    const metadataJson = JSON.stringify(metadata)
    if (existing) {
      if (
        typeof existing.content !== 'string'
        || !Number.isSafeInteger(existing.historySequence)
        || existing.historySequence < 1
      ) {
        projectionDiverged()
      }
      assertAssistantPartialTakeoverIsMonotonic(existing, {
        content,
        thinking,
        ...route,
        agentName: null,
        segments,
        toolCalls,
        attachments: null,
        metadata: metadataJson,
      }, {
        ownerKeys: ['assistantMessageId', 'requestId', 'userMessageId'],
        existingOwnerContainers: ['runtimeActivity', 'turnSettlement', 'turnInterruption'],
        candidateOwnerContainer: 'turnInterruption',
        ownerMode: 'strict_trimmed',
        attachmentsMode: 'json_empty_array',
        diverged: projectionDiverged,
      })
    }
    let historySequence: number

    ports.clearDurableProviderHistoryAuthority(database, sessionId)
    if (existing) {
      historySequence = existing.historySequence
      const updated = database.prepare(`
        UPDATE messages
        SET
          content = ?,
          backend_type = ?,
          model_id = ?,
          model_label = ?,
          provider_label = ?,
          thinking = ?,
          timestamp = ?,
          is_complete = 1,
          agent_name = NULL,
          segments = ?,
          tool_calls = ?,
          attachments = NULL,
          metadata = ?
        WHERE session_id = ? AND id = ? AND history_sequence = ? AND is_complete = 0
      `).run(
        content,
        route.backendType,
        route.modelId,
        route.modelLabel,
        route.providerLabel,
        thinking,
        timestamp,
        segments,
        toolCalls,
        metadataJson,
        sessionId,
        assistantMessageId,
        historySequence,
      )
      if (updated.changes !== 1) {
        throw new Error('active_turn_interruption_update_failed')
      }
    } else {
      const state = ports.ensureHistoryState(database, sessionId)
      historySequence = state.nextSequence
      database.prepare(`
        INSERT INTO messages (
          id,
          session_id,
          role,
          content,
          backend_type,
          model_id,
          model_label,
          provider_label,
          thinking,
          timestamp,
          history_sequence,
          is_complete,
          agent_name,
          segments,
          tool_calls,
          attachments,
          metadata
        ) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, ?)
      `).run(
        assistantMessageId,
        sessionId,
        content,
        route.backendType,
        route.modelId,
        route.modelLabel,
        route.providerLabel,
        thinking,
        timestamp,
        historySequence,
        segments,
        toolCalls,
        metadataJson,
      )
    }

    ports.recordCompletedMessage(database, sessionId, assistantMessageId)
    invalidateContextCompactionCheckpointsFromSequence(database, sessionId, historySequence)
    ports.bumpSessionHistoryRevision(
      database,
      sessionId,
      existing ? undefined : historySequence + 1,
    )
    const messageCount = ports.updateSessionMessageCount(database, sessionId, Date.now())
    return ports.buildSessionHistoryMutationResult(database, sessionId, messageCount)
  })()
}

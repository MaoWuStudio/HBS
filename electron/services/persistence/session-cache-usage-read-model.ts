// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3'
import {
  summarizeSessionCacheUsage,
  type SessionCacheAccountingMessage,
  type SessionCacheUsageRequest,
  type SessionCacheUsageResponse,
} from '@shared/chat/sessionCacheUsage'
import { normalizeProviderUsageMetadata } from '@shared/providers/messageMetadata'
import {
  getMessagesByIdsFromDatabase,
  getSessionHistoryRevisionFromDatabase,
  type DbMessage,
} from './database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './database/harness-session-transcript-owner'
import { projectHarnessCoreMessagesForRenderer } from './database/harness-core-message-renderer-projection'
import { isInheritedPlainMessageMetadata } from './database/session-branch-plain-projection'

interface CacheUsageQueryRow {
  readonly id: string
  readonly sessionId: string
  readonly role: string
  readonly content: string
  readonly backendType: string | null
  readonly modelId: string | null
  readonly timestamp: number
  readonly historySequence: number | null
  readonly isComplete: number | boolean
  readonly metadata: string | null
}

function emptyResponse(
  sessionId: string,
  historyRevision: number,
): SessionCacheUsageResponse {
  return {
    sessionId,
    historyRevision,
    cachedInputTokens: null,
    cacheMeasuredInputTokens: null,
    hasAssistantMessage: false,
  }
}

function parseMetadataObject(
  metadata: string | null | undefined,
): Record<string, unknown> | null {
  if (typeof metadata !== 'string' || !metadata) return null
  try {
    const parsed: unknown = JSON.parse(metadata)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function toDbMessage(row: CacheUsageQueryRow): DbMessage {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    content: row.content,
    backendType: row.backendType,
    modelId: row.modelId,
    timestamp: row.timestamp,
    ...(Number.isSafeInteger(row.historySequence) ? { historySequence: row.historySequence! } : {}),
    isComplete: Boolean(row.isComplete),
    metadata: row.metadata,
  }
}

function collectBoundaryExclusions(
  database: Database.Database,
  sessionId: string,
  boundaryRow: CacheUsageQueryRow,
  excludeTurnRequestIds: Set<string>,
  excludeProviderRequestIds: Set<string>,
): void {
  if (boundaryRow.role !== 'assistant') return
  let resolvedBoundary = toDbMessage(boundaryRow)
  if (isInheritedPlainMessageMetadata(resolvedBoundary.metadata)) {
    try {
      const [hydrated] = getMessagesByIdsFromDatabase(
        database,
        sessionId,
        [resolvedBoundary.id],
        { imageRead: 'text', degradeCorrupted: true },
      )
      if (hydrated) resolvedBoundary = hydrated
    } catch {
      // Fault isolation: keep boundary exclusions empty if hydration fails.
    }
  }
  try {
    const [projected] = projectHarnessCoreMessagesForRenderer([resolvedBoundary])
    const meta = parseMetadataObject(projected?.metadata)
    if (!meta) return
    if (typeof meta.requestId === 'string' && meta.requestId.trim()) {
      excludeTurnRequestIds.add(meta.requestId.trim())
    }
    const usage = normalizeProviderUsageMetadata(meta.providerUsage)
    if (usage?.providerRequestId) {
      excludeProviderRequestIds.add(usage.providerRequestId)
    }
    if (usage?.requests?.length) {
      for (const req of usage.requests) {
        if (req.providerRequestId) {
          excludeProviderRequestIds.add(req.providerRequestId)
        }
      }
    }
  } catch {
    // Isolate malformed boundary row.
  }
}

export function readSessionCacheUsageInDatabase(
  database: Database.Database,
  input: SessionCacheUsageRequest,
): SessionCacheUsageResponse {
  const normalizedSessionId = input.sessionId.trim()
  if (!normalizedSessionId) {
    return emptyResponse('', 0)
  }

  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, normalizedSessionId)
  if (owner === 'unassigned_v1') {
    assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, normalizedSessionId)
    return emptyResponse(normalizedSessionId, 0)
  }

  const historyRevision = getSessionHistoryRevisionFromDatabase(database, normalizedSessionId)
  const excludeTurnRequestIds = new Set<string>()
  const excludeProviderRequestIds = new Set<string>()
  const beforeMessageId = input.beforeMessageId?.trim()

  let rawRows: CacheUsageQueryRow[]
  if (beforeMessageId) {
    const boundaryRow = database.prepare(`
      SELECT
        id,
        session_id AS sessionId,
        role,
        '' AS content,
        backend_type AS backendType,
        model_id AS modelId,
        timestamp,
        history_sequence AS historySequence,
        is_complete AS isComplete,
        metadata
      FROM messages
      WHERE session_id = ? AND id = ?
    `).get(normalizedSessionId, beforeMessageId) as CacheUsageQueryRow | undefined

    if (!boundaryRow || !Number.isSafeInteger(boundaryRow.historySequence)) {
      return emptyResponse(normalizedSessionId, historyRevision)
    }

    collectBoundaryExclusions(
      database,
      normalizedSessionId,
      boundaryRow,
      excludeTurnRequestIds,
      excludeProviderRequestIds,
    )

    rawRows = database.prepare(`
      SELECT
        id,
        session_id AS sessionId,
        role,
        '' AS content,
        backend_type AS backendType,
        model_id AS modelId,
        timestamp,
        history_sequence AS historySequence,
        is_complete AS isComplete,
        metadata
      FROM messages
      WHERE session_id = ?
        AND role = 'assistant'
        AND history_sequence < ?
      ORDER BY history_sequence ASC, rowid ASC
    `).all(normalizedSessionId, boundaryRow.historySequence!) as CacheUsageQueryRow[]
  } else {
    rawRows = database.prepare(`
      SELECT
        id,
        session_id AS sessionId,
        role,
        '' AS content,
        backend_type AS backendType,
        model_id AS modelId,
        timestamp,
        history_sequence AS historySequence,
        is_complete AS isComplete,
        metadata
      FROM messages
      WHERE session_id = ?
        AND role = 'assistant'
      ORDER BY history_sequence ASC, rowid ASC
    `).all(normalizedSessionId) as CacheUsageQueryRow[]
  }

  if (rawRows.length === 0) {
    return emptyResponse(normalizedSessionId, historyRevision)
  }

  const inheritedIds = rawRows
    .filter((row) => isInheritedPlainMessageMetadata(row.metadata))
    .map((row) => row.id)
  const hydratedById = new Map<string, DbMessage>()
  if (inheritedIds.length > 0) {
    try {
      const hydrated = getMessagesByIdsFromDatabase(
        database,
        normalizedSessionId,
        inheritedIds,
        { imageRead: 'text', degradeCorrupted: true },
      )
      for (const row of hydrated) {
        hydratedById.set(row.id, row)
      }
    } catch {
      // Fault isolation: fall back per inherited row so one unreadable entry never aborts the session read.
      for (const id of inheritedIds) {
        try {
          const [row] = getMessagesByIdsFromDatabase(
            database,
            normalizedSessionId,
            [id],
            { imageRead: 'text', degradeCorrupted: true },
          )
          if (row) hydratedById.set(row.id, row)
        } catch {
          continue
        }
      }
    }
  }

  const accountingMessages: SessionCacheAccountingMessage[] = []
  for (const rawRow of rawRows) {
    const candidate = hydratedById.get(rawRow.id) ?? toDbMessage(rawRow)
    try {
      const [projected] = projectHarnessCoreMessagesForRenderer([candidate])
      if (!projected) continue
      accountingMessages.push({
        id: projected.id,
        role: 'assistant',
        meta: parseMetadataObject(projected.metadata),
      })
    } catch {
      continue
    }
  }

  const summary = summarizeSessionCacheUsage(
    accountingMessages,
    excludeTurnRequestIds.size > 0 || excludeProviderRequestIds.size > 0
      ? {
          ...(excludeTurnRequestIds.size > 0 ? { excludeTurnRequestIds } : {}),
          ...(excludeProviderRequestIds.size > 0 ? { excludeProviderRequestIds } : {}),
        }
      : undefined,
  )

  return {
    sessionId: normalizedSessionId,
    historyRevision,
    ...summary,
  }
}

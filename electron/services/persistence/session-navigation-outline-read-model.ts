// SPDX-License-Identifier: MPL-2.0

import type Database from 'better-sqlite3'
import {
  extractCompactionHeadline,
  summarizePromptText,
  summarizeReplyText,
  type SessionNavigationOutline,
  type SessionNavigationTurnOutline,
} from '@shared/chat/sessionNavigationOutline'
import { readContextCompactionSegmentsInDatabase } from '../harness/compaction/context-compaction-session-store'
import { readHarnessCoreContextCompactionSummary } from '../harness/compaction/context-compaction-projection'
import { getSessionHistoryRevisionFromDatabase } from './database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './database/harness-session-transcript-owner'
import {
  readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase,
  readHbsHarnessCoreContextResetInDatabase,
} from './database/hbs-harness-storage'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './database/product-visible-message-count'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY, OUTLINE_PREVIEW_CHARACTERS } from './database/session-branch-plain-projection'
import { readStoredContentExcerptsByDigest, STORED_TEXT_SLOTS_MANIFEST_KEY } from './database/session-text-storage'

interface OutlineMessageRow {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly timestamp: number
  readonly historySequence: number | null
  readonly isComplete: number
  readonly contentPreview: string
  readonly contentDigest?: string | null
  readonly hasAttachments: number
  readonly hasToolCalls: number
  readonly voiceCallId: string | null
  readonly syntheticUser: number | boolean | null
  readonly syntheticAssistant: number | boolean | null
}

interface CompactionBoundaryNote {
  headline?: string
}

interface MutableTurnDraft {
  id: string
  replyMessageId?: string
  timestamp: number
  endTimestamp: number
  promptExcerpt: string
  replyExcerpt: string
  hasToolCalls: boolean
  hasIncompleteAssistant: boolean
  compactionBoundaryAfter?: boolean
  compactionHeadline?: string
  kind?: 'turn' | 'voice'
  voiceCallId?: string
}

function collectCompactionBoundaries(
  database: Database.Database,
  sessionId: string,
  owner: 'core_v1' | 'legacy',
  rows: readonly OutlineMessageRow[],
): ReadonlyMap<string, CompactionBoundaryNote> {
  const notes = new Map<string, CompactionBoundaryNote>()
  if (owner === 'core_v1') {
    for (const entry of readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(database, sessionId)) {
      if (!entry.anchorMessageId) continue
      let headline: string | undefined
      try {
        headline = extractCompactionHeadline(readHarnessCoreContextCompactionSummary(entry.checkpoint))
      } catch {
        headline = undefined
      }
      const existing = notes.get(entry.anchorMessageId)
      notes.set(entry.anchorMessageId, {
        ...(existing?.headline || headline ? { headline: headline ?? existing?.headline } : {}),
      })
    }
    const reset = readHbsHarnessCoreContextResetInDatabase(database, sessionId)
    if (reset?.anchorMessageId && !notes.has(reset.anchorMessageId)) {
      notes.set(reset.anchorMessageId, {})
    }
    return notes
  }

  for (const segment of readContextCompactionSegmentsInDatabase(database, sessionId)) {
    const checkpoint = segment.replacementCheckpoint
    if (!checkpoint) continue
    let anchorId: string | undefined = rows.find(
      row => row.id === checkpoint.prefixEndMessageId && row.role === 'assistant',
    )?.id
    if (!anchorId) {
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index]!
        if (
          row.role === 'assistant'
          && Number.isSafeInteger(row.historySequence)
          && row.historySequence! <= checkpoint.prefixEndSequence
        ) {
          anchorId = row.id
          break
        }
      }
    }
    if (!anchorId) continue
    const summaryText = typeof segment.summary === 'string' ? segment.summary : ''
    const headline = extractCompactionHeadline(summaryText)
    const existing = notes.get(anchorId)
    notes.set(anchorId, {
      ...(existing?.headline || headline ? { headline: headline ?? existing?.headline } : {}),
    })
  }
  return notes
}

function finalizeTurnDraft(draft: MutableTurnDraft): SessionNavigationTurnOutline {
  const replyExcerpt = draft.replyExcerpt
    || (draft.hasIncompleteAssistant
      ? '正在回复…'
      : draft.hasToolCalls
        ? '已完成工具操作'
        : '')
  return {
    id: draft.id,
    ...(draft.replyMessageId ? { replyMessageId: draft.replyMessageId } : {}),
    timestamp: draft.timestamp,
    endTimestamp: Math.max(draft.timestamp, draft.endTimestamp),
    promptExcerpt: draft.promptExcerpt,
    replyExcerpt,
    ...(draft.compactionBoundaryAfter ? { compactionBoundaryAfter: true } : {}),
    ...(draft.compactionHeadline ? { compactionHeadline: draft.compactionHeadline } : {}),
    ...(draft.kind === 'voice' ? { kind: 'voice' } : {}),
  }
}

export function readSessionNavigationOutlineInDatabase(
  database: Database.Database,
  sessionId: string,
): SessionNavigationOutline {
  const normalizedSessionId = sessionId.trim()
  if (!normalizedSessionId) {
    return { sessionId: '', historyRevision: 0, turns: [] }
  }
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, normalizedSessionId)
  if (owner === 'unassigned_v1') {
    assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, normalizedSessionId)
    return { sessionId: normalizedSessionId, historyRevision: 0, turns: [] }
  }

  const historyRevision = getSessionHistoryRevisionFromDatabase(database, normalizedSessionId)
  const contentPreview = `substr(COALESCE(content, ''), 1, ${OUTLINE_PREVIEW_CHARACTERS})`
  const inheritedPreviewPath = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}[3]`
  const packedContentDigestPath = `$.${STORED_TEXT_SLOTS_MANIFEST_KEY}.c`
  // Lightweight branch rows carry the same short excerpt in their immutable
  // message reference, so opening the outline does not decode every body.
  const previewExpression = owner === 'core_v1' ? `CASE WHEN content = '' AND json_valid(metadata) THEN
    CASE WHEN json_type(metadata, '${inheritedPreviewPath}') = 'text'
      THEN substr(json_extract(metadata, '${inheritedPreviewPath}'), 1, ${OUTLINE_PREVIEW_CHARACTERS})
      ELSE ${contentPreview} END ELSE ${contentPreview} END` : contentPreview
  const packedDigestExpression = owner === 'core_v1'
    ? `CASE WHEN content = '' AND json_valid(metadata) AND json_type(metadata, '${packedContentDigestPath}') = 'text'
        THEN json_extract(metadata, '${packedContentDigestPath}') ELSE NULL END`
    : 'NULL'
  const rawRows = database.prepare(`
    SELECT
      id,
      role,
      timestamp,
      history_sequence AS historySequence,
      is_complete AS isComplete,
      ${previewExpression} AS contentPreview,
      ${packedDigestExpression} AS contentDigest,
      CASE WHEN attachments IS NOT NULL AND length(attachments) > 2 THEN 1 ELSE 0 END AS hasAttachments,
      CASE WHEN tool_calls IS NOT NULL AND length(tool_calls) > 2 THEN 1 ELSE 0 END AS hasToolCalls,
      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.hbsLiveVoiceCallTurnV1.callId') ELSE NULL END AS voiceCallId,
      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.hbsLiveVoiceCallTurnV1.syntheticUserPlaceholder') ELSE NULL END AS syntheticUser,
      CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.hbsLiveVoiceCallTurnV1.syntheticAssistantPlaceholder') ELSE NULL END AS syntheticAssistant
    FROM messages
    WHERE session_id = ?
      AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
      AND role IN ('user', 'assistant')
    ORDER BY history_sequence ASC, rowid ASC
  `).all(normalizedSessionId) as OutlineMessageRow[]

  if (rawRows.length === 0) {
    return { sessionId: normalizedSessionId, historyRevision, turns: [] }
  }

  const packedDigests = rawRows
    .map((row) => (row.contentPreview === '' && typeof row.contentDigest === 'string' ? row.contentDigest : null))
    .filter((digest): digest is string => digest !== null)
  const packedExcerpts = packedDigests.length > 0
    ? readStoredContentExcerptsByDigest(database, packedDigests, OUTLINE_PREVIEW_CHARACTERS)
    : undefined
  const rows: readonly OutlineMessageRow[] = packedExcerpts && packedExcerpts.size > 0
    ? rawRows.map((row) => {
        if (row.contentPreview !== '' || typeof row.contentDigest !== 'string') return row
        const excerpt = packedExcerpts.get(row.contentDigest)
        return excerpt !== undefined ? { ...row, contentPreview: excerpt } : row
      })
    : rawRows

  const boundaries = collectCompactionBoundaries(database, normalizedSessionId, owner, rows)
  const drafts: MutableTurnDraft[] = []
  let current: MutableTurnDraft | null = null

  const applyBoundaryNote = (target: MutableTurnDraft, rowId: string) => {
    const boundary = boundaries.get(rowId)
    if (!boundary) return
    target.compactionBoundaryAfter = true
    if (boundary.headline) target.compactionHeadline = boundary.headline
  }

  for (const row of rows) {
    const voiceCallId = typeof row.voiceCallId === 'string' && row.voiceCallId.trim()
      ? row.voiceCallId.trim()
      : undefined
    if (voiceCallId) {
      if (!current || current.voiceCallId !== voiceCallId) {
        if (current) drafts.push(current)
        current = {
          id: row.id,
          timestamp: row.timestamp,
          endTimestamp: row.timestamp,
          promptExcerpt: row.role === 'user' && !row.syntheticUser
            ? summarizePromptText(row.contentPreview, '实时语音通话')
            : '实时语音通话',
          replyExcerpt: row.role === 'assistant' && !row.syntheticAssistant
            ? summarizeReplyText(row.contentPreview)
            : '',
          hasToolCalls: Boolean(row.hasToolCalls),
          hasIncompleteAssistant: row.role === 'assistant' && row.isComplete === 0,
          kind: 'voice',
          voiceCallId,
        }
      } else {
        current.endTimestamp = Math.max(current.endTimestamp, row.timestamp)
        if (row.role === 'user' && !row.syntheticUser && current.promptExcerpt === '实时语音通话') {
          current.promptExcerpt = summarizePromptText(row.contentPreview, '实时语音通话')
        }
        if (row.role === 'assistant' && !row.syntheticAssistant && !current.replyExcerpt) {
          current.replyExcerpt = summarizeReplyText(row.contentPreview)
        }
      }
      applyBoundaryNote(current, row.id)
      continue
    }

    if (row.role === 'user') {
      if (current) drafts.push(current)
      current = {
        id: row.id,
        timestamp: row.timestamp,
        endTimestamp: row.timestamp,
        promptExcerpt: summarizePromptText(
          row.contentPreview,
          row.hasAttachments ? '附件与引用' : '用户消息',
        ),
        replyExcerpt: '',
        hasToolCalls: false,
        hasIncompleteAssistant: false,
      }
      applyBoundaryNote(current, row.id)
      continue
    }

    // Assistant row
    if (!current || current.voiceCallId) {
      if (current) drafts.push(current)
      current = {
        id: row.id,
        replyMessageId: row.id,
        timestamp: row.timestamp,
        endTimestamp: row.timestamp,
        promptExcerpt: summarizeReplyText(row.contentPreview) || '助手消息',
        replyExcerpt: '',
        hasToolCalls: Boolean(row.hasToolCalls),
        hasIncompleteAssistant: row.isComplete === 0,
      }
      applyBoundaryNote(current, row.id)
      continue
    }

    current.replyMessageId = row.id
    current.endTimestamp = Math.max(current.endTimestamp, row.timestamp)
    current.hasToolCalls ||= Boolean(row.hasToolCalls)
    current.hasIncompleteAssistant = row.isComplete === 0
    if (!current.replyExcerpt) {
      const candidateExcerpt = summarizeReplyText(row.contentPreview)
      if (candidateExcerpt) current.replyExcerpt = candidateExcerpt
    }
    applyBoundaryNote(current, row.id)
  }

  if (current) drafts.push(current)

  return {
    sessionId: normalizedSessionId,
    historyRevision,
    turns: drafts.map(finalizeTurnDraft),
  }
}

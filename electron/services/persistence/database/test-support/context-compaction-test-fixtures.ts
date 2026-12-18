// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE } from '../context-compaction-schema'

interface CheckpointFixture {
  kind: 'history-replacement'
  sourceHistoryRevision: number
  prefixEndSequence: number
  prefixEndMessageId: string
  projectionKey: string
  parentSegmentId?: string
  [key: string]: unknown
}

interface SegmentFixture {
  id: string
  sessionId: string
  createdAt: string
  replacementCheckpoint: CheckpointFixture
  [key: string]: unknown
}

export function insertContextCompactionCheckpointForTest(
  database: Database.Database,
  segment: SegmentFixture,
  updatedAt: number,
): void {
  const serialized = JSON.stringify(segment)
  const checkpoint = segment.replacementCheckpoint
  database.prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
      created_at, updated_at, checkpoint_kind, prefix_end_sequence,
      prefix_end_message_id, source_history_revision, projection_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'history-replacement', ?, ?, ?, ?)
  `).run(
    segment.sessionId,
    segment.id,
    checkpoint.parentSegmentId ?? null,
    serialized,
    Buffer.byteLength(serialized, 'utf8'),
    Date.parse(segment.createdAt),
    updatedAt,
    checkpoint.prefixEndSequence,
    checkpoint.prefixEndMessageId,
    checkpoint.sourceHistoryRevision,
    checkpoint.projectionKey,
  )
}

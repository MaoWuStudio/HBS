// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import type { ChatDatabaseStorageSummary } from './storage-management-service'
import {
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
} from './database/hbs-harness-storage-schema'

function hasSqliteTable(database: Database.Database, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { present?: number } | undefined
  return row?.present === 1
}

function readDatabaseSummary(database: Database.Database): ChatDatabaseStorageSummary | null {
  if (!hasSqliteTable(database, 'sessions')) {
    return null
  }

  const hasMessages = hasSqliteTable(database, 'messages')
  const hasCoreState = hasSqliteTable(database, HBS_HARNESS_CORE_SESSION_STATE_TABLE)
  const hasCoreCheckpoints = hasSqliteTable(database, HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)
  const hasImages = hasSqliteTable(database, 'session_image_blobs')
  const hasTexts = hasSqliteTable(database, 'session_text_blobs')
  const hasHistory = hasSqliteTable(database, 'session_history_entries') && hasSqliteTable(database, 'session_history_rollouts')
  const hasRewinds = hasSqliteTable(database, 'session_history_rewinds')
  const historyJoin = hasHistory ? `LEFT JOIN (
    SELECT r.session_id, SUM(octet_length(e.payload_json)) AS history_bytes
    FROM session_history_entries e JOIN session_history_rollouts r USING(rollout_id)
    GROUP BY r.session_id
  ) history ON history.session_id = s.id` : ''
  const rewindJoin = hasRewinds ? `LEFT JOIN (
    SELECT session_id, SUM(octet_length(auxiliary_json)) AS rewind_bytes
    FROM session_history_rewinds GROUP BY session_id
  ) rewinds ON rewinds.session_id = s.id` : ''

  // Share one physical image equally among the sessions retaining it, including archived history.
  const imageJoin = hasImages ? `LEFT JOIN (
    WITH owners AS (
      SELECT owner AS session_id, digest FROM message_image_refs
      UNION
      SELECT r.session_id, h.digest FROM history_image_refs h
        JOIN session_history_rollouts r ON r.rollout_id = h.owner
        JOIN sessions live ON live.id = r.session_id
    ), shares AS (
      SELECT owners.session_id, length(b.bytes) * 1.0 / count(*) OVER (PARTITION BY owners.digest) AS bytes
      FROM owners JOIN session_image_blobs b USING(digest)
    )
    SELECT session_id, SUM(bytes) AS image_bytes FROM shares GROUP BY session_id
  ) images ON images.session_id = s.id` : ''

  // Share one physical text blob equally among the sessions retaining it, including archived history.
  const textJoin = hasTexts ? `LEFT JOIN (
    WITH owners AS (
      SELECT owner AS session_id, digest FROM message_text_refs
      UNION
      SELECT r.session_id, h.digest FROM history_text_refs h
        JOIN session_history_rollouts r ON r.rollout_id = h.owner
        JOIN sessions live ON live.id = r.session_id
    ), shares AS (
      SELECT owners.session_id, length(b.bytes) * 1.0 / count(*) OVER (PARTITION BY owners.digest) AS bytes
      FROM owners JOIN session_text_blobs b USING(digest)
    )
    SELECT session_id, SUM(bytes) AS text_bytes FROM shares GROUP BY session_id
  ) texts ON texts.session_id = s.id` : ''

  const messageJoin = hasMessages
    ? `LEFT JOIN (
        SELECT
          session_id,
          SUM(
            COALESCE(octet_length(content), 0)
            + COALESCE(octet_length(thinking), 0)
            + COALESCE(octet_length(segments), 0)
            + COALESCE(octet_length(tool_calls), 0)
            + COALESCE(octet_length(attachments), 0)
            + COALESCE(octet_length(metadata), 0)
          ) AS msg_bytes
        FROM messages
        GROUP BY session_id
      ) msg ON msg.session_id = s.id`
    : ''

  const coreStateJoin = hasCoreState
    ? `LEFT JOIN (
        SELECT
          session_id,
          COALESCE(octet_length(system_prompt), 0)
            + COALESCE(octet_length(metadata_json), 0) AS state_bytes
        FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
      ) cs ON cs.session_id = s.id`
    : ''

  const coreCheckpointsJoin = hasCoreCheckpoints
    ? `LEFT JOIN (
        SELECT
          session_id,
          SUM(
            COALESCE(octet_length(source_message_ids_json), 0)
            + COALESCE(octet_length(summary_json), 0)
            + COALESCE(octet_length(metadata_json), 0)
          ) AS cp_bytes
        FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
        GROUP BY session_id
      ) cp ON cp.session_id = s.id`
    : ''

  const payloadExprParts = [
    'COALESCE(octet_length(s.title), 0)',
    'COALESCE(octet_length(s.metadata), 0)',
    ...(hasMessages ? ['COALESCE(msg.msg_bytes, 0)'] : []),
    ...(hasHistory ? ['COALESCE(history.history_bytes, 0)'] : []),
    ...(hasRewinds ? ['COALESCE(rewinds.rewind_bytes, 0)'] : []),
    ...(hasImages ? ['COALESCE(images.image_bytes, 0)'] : []),
    ...(hasTexts ? ['COALESCE(texts.text_bytes, 0)'] : []),
    ...(hasCoreState ? ['COALESCE(cs.state_bytes, 0)'] : []),
    ...(hasCoreCheckpoints ? ['COALESCE(cp.cp_bytes, 0)'] : []),
  ]

  const rows = database.prepare(`
    SELECT
      CASE
        WHEN json_valid(s.metadata)
          AND COALESCE(
            json_extract(s.metadata, '$.trashKind') = 'session'
              AND json_type(s.metadata, '$.trashedAt') = 'text',
            0
          )
        THEN 'trashed'
        WHEN json_valid(s.metadata)
          AND json_type(s.metadata) = 'object'
          AND (
            json_type(s.metadata, '$.parentSessionId') IS NOT NULL
            OR json_type(s.metadata, '$."${AGENT_TASK_METADATA_KEY}"') IS NOT NULL
          )
        THEN 'subagent'
        WHEN json_valid(s.metadata)
          AND json_type(s.metadata) = 'object'
          AND json_type(s.metadata, '$.archivedAt') IN ('integer', 'real')
          AND json_extract(s.metadata, '$.archivedAt') > 0
        THEN 'archived'
        ELSE 'active'
      END AS bucket,
      COUNT(*) AS session_count,
      COALESCE(SUM(${payloadExprParts.join(' + ')}), 0) AS payload_bytes
    FROM sessions s
    ${messageJoin}
    ${historyJoin}
    ${rewindJoin}
    ${imageJoin}
    ${textJoin}
    ${coreStateJoin}
    ${coreCheckpointsJoin}
    GROUP BY bucket
  `).all() as ReadonlyArray<{
    readonly bucket: 'active' | 'subagent' | 'archived' | 'trashed'
    readonly session_count: number
    readonly payload_bytes: number
  }>

  let activeSessionCount = 0
  let subagentSessionCount = 0
  let archivedSessionCount = 0
  let trashedSessionCount = 0
  let activePayloadBytes = 0
  let subagentPayloadBytes = 0
  let archivedPayloadBytes = 0
  let trashedPayloadBytes = 0

  for (const row of rows) {
    const count = Math.max(0, Math.trunc(Number(row.session_count) || 0))
    const bytes = Math.max(0, Math.trunc(Number(row.payload_bytes) || 0))
    if (row.bucket === 'trashed') {
      trashedSessionCount = count
      trashedPayloadBytes = bytes
    } else if (row.bucket === 'subagent') {
      subagentSessionCount = count
      subagentPayloadBytes = bytes
    } else if (row.bucket === 'archived') {
      archivedSessionCount = count
      archivedPayloadBytes = bytes
    } else {
      activeSessionCount = count
      activePayloadBytes = bytes
    }
  }

  // Count physical rows once, even when multiple sessions or rollouts share a body.
  // Retained ancestors may outlive their originating session.
  function bytes(sql: string) {
    return Number(database.prepare(sql).pluck().get() ?? 0)
  }
  return {
    sessionStorage: {
      historyBytes: hasHistory ? bytes('SELECT SUM(octet_length(payload_json)) FROM session_history_entries') : 0,
      rewindBytes: hasRewinds ? bytes('SELECT SUM(octet_length(auxiliary_json)) FROM session_history_rewinds') : 0,
      imageBytes: hasImages ? bytes('SELECT SUM(length(bytes)) FROM session_image_blobs') : 0,
      textBytes: hasTexts ? bytes('SELECT SUM(length(bytes)) FROM session_text_blobs') : 0,
      compressionSavingsBytes: hasTexts ? bytes('SELECT SUM(raw_byte_length - length(bytes)) FROM session_text_blobs') : 0,
    },
    activeSessionCount,
    subagentSessionCount,
    archivedSessionCount,
    trashedSessionCount,
    activePayloadBytes,
    subagentPayloadBytes,
    archivedPayloadBytes,
    trashedPayloadBytes,
  }
}

const database = new Database(workerData as string, { readonly: true, fileMustExist: true })
let summary: ChatDatabaseStorageSummary | null
try {
  summary = database.transaction(() => readDatabaseSummary(database))()
} finally {
  database.close()
}
parentPort!.postMessage(summary)

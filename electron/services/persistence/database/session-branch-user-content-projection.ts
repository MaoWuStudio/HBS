// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import {
  MainProviderUserContentProjectionStore,
  type MainProviderUserContentProjectionMessage,
  type MainProviderUserContentProjectionRecord,
} from './main-provider-user-content-store'
import {
  hashMainProviderUserContent,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
} from './main-provider-user-content-projection-contract'
import { MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE } from './context-compaction-schema'

/**
 * Loads only hash/schema/history-verified source records. The returned record's
 * providerContent remains source-session data and must never be copied.
 */
export function loadPortableSessionBranchUserContent(
  database: Database.Database,
  messages: readonly MainProviderUserContentProjectionMessage[],
): ReadonlyMap<string, MainProviderUserContentProjectionRecord> {
  return new MainProviderUserContentProjectionStore(() => database)
    .loadVerifiedForMessages(messages)
}

/**
 * Rebinds the source's pre-hydration, summary-safe user bytes to the target
 * message. Both target projections intentionally use that safe form: Host
 * runtime hydration and turn-tail bytes are rebuilt only for a future turn.
 */
export function insertPortableSessionBranchUserContent(input: Readonly<{
  database: Database.Database
  source: MainProviderUserContentProjectionRecord
  targetSessionId: string
  targetMessageId: string
  targetHistorySequence: number
  targetPersistedContent: string
  timestamp: number
}>): void {
  const portableContent = input.source.summarySafeContent
  const persistedContentHash = hashMainProviderUserContent(input.targetPersistedContent)
  const portableContentHash = hashMainProviderUserContent(portableContent)
  const inserted = input.database.prepare(`
    INSERT INTO ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} (
      session_id, message_id, history_sequence, schema_version,
      projection_key, persisted_content_hash, summary_safe_content,
      summary_safe_content_hash, provider_content, provider_content_hash,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.targetSessionId,
    input.targetMessageId,
    input.targetHistorySequence,
    MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
    MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
    persistedContentHash,
    portableContent,
    portableContentHash,
    portableContent,
    portableContentHash,
    input.timestamp,
    input.timestamp,
  )
  if (inserted.changes !== 1) {
    throw new Error(`Cannot bind portable user content to branch message "${input.targetMessageId}".`)
  }
}

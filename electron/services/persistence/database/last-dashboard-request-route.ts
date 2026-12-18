// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { SessionDashboardRates } from '@shared/providers/providerRateLimits'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './hbs-harness-message-codec'
import { HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY } from './hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_TURNS_TABLE } from './hbs-harness-storage-schema'

/** Recover only the last real request's route, without loading conversation text or attachments. */
export function lastDashboardRequestRoute(db: Database.Database, sessionId: string, expectedFingerprint?: string, provider: SessionDashboardRates['provider'] = 'openai'): Pick<SessionDashboardRates, 'credentialId' | 'model' | 'endpointFingerprint'> | undefined {
  const wrapper = `$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}.metadata.${HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY}`
  const route = `${wrapper}.metadata.providerCredentialRouting`
  const identity = `${wrapper}.metadata.providerDispatchRecord.contextWindowIdentity`
  const row = db.prepare(`
    SELECT json_extract(m.metadata, '${route}.credentialId') AS credentialId, t.model_id AS model,
           json_extract(m.metadata, '${identity}.endpointFingerprint') AS endpointFingerprint
    FROM (SELECT session_id, assistant_message_id, model_id, status FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
          WHERE session_id = ? ORDER BY turn_ordinal DESC LIMIT 1) t
    JOIN messages m ON m.session_id = t.session_id AND m.id = t.assistant_message_id
    WHERE t.status = 'completed' AND m.role = 'assistant' AND m.is_complete = 1 AND json_valid(m.metadata)
      AND json_extract(m.metadata, '${wrapper}.schemaVersion') = 1
      AND json_extract(m.metadata, '${route}.provider') = ?
      AND json_extract(m.metadata, '${identity}.provider') = ?
  `).get(sessionId, provider, provider) as { credentialId: unknown; model: unknown; endpointFingerprint: unknown } | undefined
  if (typeof row?.credentialId !== 'string' || !row.credentialId.trim() || typeof row.model !== 'string' || !row.model.trim()
    || typeof row.endpointFingerprint !== 'string' || !row.endpointFingerprint || expectedFingerprint !== undefined && row.endpointFingerprint !== expectedFingerprint) return
  return { credentialId: row.credentialId, model: row.model, endpointFingerprint: row.endpointFingerprint }
}

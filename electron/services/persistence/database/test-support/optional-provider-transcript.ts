// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

/** Optional provider-owned data exercises cleanup even when the main schema omits this table. */
export function createOptionalProviderTranscriptTable(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS openai_compatible_provider_transcripts (
      session_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      endpoint_fingerprint TEXT NOT NULL,
      model TEXT NOT NULL,
      profile TEXT NOT NULL,
      transcript_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, provider, endpoint_fingerprint, model, profile),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
  `)
}

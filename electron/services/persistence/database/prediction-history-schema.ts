// SPDX-License-Identifier: MPL-2.0
/** Separate from transcript, full-text search, learning and the usage ledger. */
export const PREDICTION_HISTORY_SCHEMA_SQL = `
  CREATE TABLE prediction_batches (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    owner_key TEXT NOT NULL,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    anchor_id TEXT NOT NULL,
    anchor_version TEXT NOT NULL,
    checkpoint TEXT,
    request_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('completion','next_turn')),
    model TEXT NOT NULL,
    source TEXT NOT NULL,
    direction TEXT,
    UNIQUE (owner_key, request_id)
  );
  CREATE INDEX prediction_batch_page ON prediction_batches(owner_key,anchor_id,anchor_version,sequence);
  CREATE INDEX prediction_batch_session ON prediction_batches(session_id);
  CREATE TABLE prediction_candidates (
    id TEXT PRIMARY KEY NOT NULL,
    batch_id TEXT NOT NULL REFERENCES prediction_batches(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    text TEXT NOT NULL,
    favorite INTEGER NOT NULL DEFAULT 0,
    event TEXT,
    UNIQUE (batch_id, ordinal)
  );
`

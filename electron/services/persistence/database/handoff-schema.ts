// SPDX-License-Identifier: MPL-2.0
export const HANDOFF_SCHEMA_SQL = `
  CREATE TABLE chat_handoff_operations (
    operation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    mode TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    authority_hash TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    policy_hash TEXT NOT NULL,
    source_revision INTEGER NOT NULL,
    source_ids TEXT NOT NULL,
    source_start INTEGER NOT NULL,
    previous_checkpoint TEXT,
    original_turn_id TEXT,
    continuation_message_id TEXT,
    goal_id TEXT,
    goal_revision INTEGER,
    model_label TEXT NOT NULL,
    focus TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    checkpoint_id TEXT,
    before_tokens INTEGER,
    after_tokens INTEGER,
    batches INTEGER,
    reused_from TEXT
  ) WITHOUT ROWID;
  CREATE INDEX chat_handoff_session ON chat_handoff_operations(session_id, created_at DESC);
  CREATE TABLE chat_handoff_revisions (
    operation_id TEXT NOT NULL REFERENCES chat_handoff_operations(operation_id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(operation_id, version)
  ) WITHOUT ROWID;
`

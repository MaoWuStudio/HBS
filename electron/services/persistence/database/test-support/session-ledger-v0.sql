-- SPDX-License-Identifier: MPL-2.0
-- Synthetic session from c0a9782f. Keep this input independent of current DDL and encoders.
PRAGMA defer_foreign_keys = ON;
BEGIN;
CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER DEFAULT 0,
      metadata TEXT
    );
CREATE TABLE session_security_instances (
      session_id TEXT PRIMARY KEY,
      instance_id TEXT UNIQUE NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE messages (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      backend_type TEXT,
      model_id TEXT,
      model_label TEXT,
      provider_label TEXT,
      thinking TEXT,
      timestamp INTEGER NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      is_complete INTEGER DEFAULT 1,
      agent_name TEXT,
      segments TEXT,
      tool_calls TEXT,
      attachments TEXT,
      metadata TEXT,
      PRIMARY KEY (session_id, id),
      UNIQUE (session_id, history_sequence),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE INDEX idx_messages_session_ts
      ON messages(session_id, timestamp);
CREATE TABLE context_compaction_session_history_state (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE context_compaction_session_segments (
      session_id TEXT NOT NULL,
      segment_id TEXT NOT NULL,
      parent_segment_id TEXT,
      segment_json TEXT NOT NULL,
      segment_bytes INTEGER NOT NULL CHECK (segment_bytes > 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      checkpoint_kind TEXT NOT NULL CHECK (
        checkpoint_kind = 'history-replacement'
      ),
      prefix_end_sequence INTEGER NOT NULL CHECK (prefix_end_sequence >= 0),
      prefix_end_message_id TEXT,
      source_history_revision INTEGER NOT NULL CHECK (source_history_revision >= 0),
      projection_key TEXT NOT NULL,
      PRIMARY KEY (session_id, segment_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
CREATE TABLE main_provider_user_content_projections (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
      projection_key TEXT NOT NULL,
      persisted_content_hash TEXT NOT NULL,
      summary_safe_content TEXT NOT NULL,
      summary_safe_content_hash TEXT NOT NULL,
      provider_content TEXT NOT NULL,
      provider_content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, message_id),
      UNIQUE (session_id, history_sequence),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id, message_id)
        REFERENCES messages(session_id, id) ON DELETE CASCADE
    );
CREATE INDEX idx_main_provider_user_content_projections_session
      ON main_provider_user_content_projections(session_id, history_sequence);
CREATE INDEX idx_context_compaction_session_segments_session
      ON context_compaction_session_segments(session_id, updated_at DESC);
CREATE INDEX idx_context_compaction_session_segments_boundary
      ON context_compaction_session_segments(
        session_id,
        checkpoint_kind,
        prefix_end_sequence DESC,
        updated_at DESC
      );
CREATE TABLE session_history_rollouts (
      rollout_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      history_base_rollout_id TEXT,
      history_base_end_ordinal_exclusive INTEGER,
      created_from_rollout_id TEXT,
      operation_kind TEXT NOT NULL,
      boundary_message_id TEXT,
      origin_session_id TEXT,
      origin_rollout_id TEXT,
      schema_version INTEGER NOT NULL DEFAULT 3,
      created_at INTEGER NOT NULL,
      sealed_at INTEGER,
      CHECK (operation_kind IN ('initial', 'edit_resend', 'regenerate', 'revert', 'branch_reference')),
      CHECK (
        (history_base_rollout_id IS NULL AND history_base_end_ordinal_exclusive IS NULL)
        OR (
          history_base_rollout_id IS NOT NULL
          AND history_base_end_ordinal_exclusive >= 0
        )
      )
    );
CREATE TABLE session_history_entries (
      rollout_id TEXT NOT NULL,
      entry_ordinal INTEGER NOT NULL CHECK (entry_ordinal >= 0),
      message_id TEXT NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      item_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (rollout_id, entry_ordinal),
      FOREIGN KEY (rollout_id)
        REFERENCES session_history_rollouts(rollout_id)
        ON DELETE CASCADE
    );
CREATE TABLE session_history_heads (
      session_id TEXT PRIMARY KEY,
      current_rollout_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (current_rollout_id)
        REFERENCES session_history_rollouts(rollout_id)
    );
CREATE INDEX idx_session_history_rollouts_session
      ON session_history_rollouts(session_id, created_at DESC);
CREATE INDEX idx_session_history_rollouts_base
      ON session_history_rollouts(history_base_rollout_id);
CREATE INDEX idx_session_history_entries_message
      ON session_history_entries(rollout_id, history_sequence, entry_ordinal);
CREATE INDEX idx_session_history_entries_message_id
      ON session_history_entries(rollout_id, message_id, entry_ordinal);
CREATE TABLE session_history_rewinds (
      rewind_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'undone', 'superseded')),
      original_rewind_id TEXT,
      source_rollout_id TEXT NOT NULL,
      source_end_ordinal_exclusive INTEGER NOT NULL CHECK (source_end_ordinal_exclusive >= 0),
      source_history_revision INTEGER NOT NULL CHECK (source_history_revision >= 0),
      rewound_rollout_id TEXT NOT NULL,
      boundary_message_id TEXT NOT NULL,
      boundary_history_sequence INTEGER NOT NULL CHECK (boundary_history_sequence >= 1),
      prefix_anchor_message_id TEXT,
      archived_turn_count INTEGER NOT NULL CHECK (archived_turn_count >= 1),
      created_at INTEGER NOT NULL,
      committed_message_id TEXT,
      committed_at INTEGER,
      auxiliary_json TEXT,
      UNIQUE (session_id, request_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (source_rollout_id) REFERENCES session_history_rollouts(rollout_id)
    );
CREATE INDEX idx_session_history_rewinds_recoverable
      ON session_history_rewinds(session_id, rewind_id) WHERE status IN ('pending','superseded') AND
  CASE WHEN json_valid(auxiliary_json) THEN json_type(auxiliary_json, '$.schemaVersion') IN ('integer','real')
    AND json_extract(auxiliary_json, '$.schemaVersion') = 1 ELSE 0 END;
CREATE UNIQUE INDEX idx_session_history_rewinds_pending
      ON session_history_rewinds(session_id) WHERE status = 'pending';
CREATE INDEX idx_session_history_rewinds_session
      ON session_history_rewinds(session_id, created_at, rewind_id);
CREATE TABLE session_image_blobs (digest TEXT PRIMARY KEY NOT NULL, bytes BLOB NOT NULL);
CREATE TABLE session_image_thumbnails (
      digest TEXT PRIMARY KEY NOT NULL REFERENCES session_image_blobs(digest) ON DELETE CASCADE,
      recipe TEXT NOT NULL, checksum TEXT NOT NULL, bytes BLOB NOT NULL
    ) WITHOUT ROWID;
CREATE TABLE message_image_refs (
        owner TEXT NOT NULL, slot_key TEXT NOT NULL,
        digest TEXT NOT NULL REFERENCES session_image_blobs(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES messages(session_id,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
CREATE INDEX idx_message_image_refs_digest ON message_image_refs(digest);
CREATE TABLE history_image_refs (
        owner TEXT NOT NULL, slot_key INTEGER NOT NULL,
        digest TEXT NOT NULL REFERENCES session_image_blobs(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES session_history_entries(rollout_id,entry_ordinal) ON DELETE CASCADE
      ) WITHOUT ROWID;
CREATE INDEX idx_history_image_refs_digest ON history_image_refs(digest);
CREATE TRIGGER gc_message_image_refs AFTER DELETE ON message_image_refs BEGIN
        DELETE FROM session_image_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM message_image_refs WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM history_image_refs WHERE digest = OLD.digest);
      END;
CREATE TRIGGER gc_history_image_refs AFTER DELETE ON history_image_refs BEGIN
        DELETE FROM session_image_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM message_image_refs WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM history_image_refs WHERE digest = OLD.digest);
      END;
CREATE TABLE session_text_blobs (
      digest TEXT PRIMARY KEY NOT NULL,
      encoding INTEGER NOT NULL DEFAULT 0 CHECK (encoding IN (0, 1)),
      raw_byte_length INTEGER NOT NULL CHECK (raw_byte_length >= 0),
      bytes BLOB NOT NULL
    );
CREATE INDEX idx_session_text_blobs_raw_large
      ON session_text_blobs(raw_byte_length)
      WHERE encoding = 0 AND raw_byte_length >= 1024;
CREATE TABLE session_text_compression_skip (
      digest TEXT PRIMARY KEY NOT NULL REFERENCES session_text_blobs(digest) ON DELETE CASCADE
    ) WITHOUT ROWID;
CREATE TABLE message_text_refs (
        owner TEXT NOT NULL,
        slot_key TEXT NOT NULL,
        digest TEXT NOT NULL REFERENCES session_text_blobs(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES messages(session_id,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
CREATE INDEX idx_message_text_refs_digest ON message_text_refs(digest);
CREATE TABLE history_text_refs (
        owner TEXT NOT NULL,
        slot_key INTEGER NOT NULL,
        digest TEXT NOT NULL REFERENCES session_text_blobs(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES session_history_entries(rollout_id,entry_ordinal) ON DELETE CASCADE
      ) WITHOUT ROWID;
CREATE INDEX idx_history_text_refs_digest ON history_text_refs(digest);
CREATE TRIGGER gc_message_text_refs AFTER DELETE ON message_text_refs BEGIN
        DELETE FROM session_text_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM message_text_refs WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM history_text_refs WHERE digest = OLD.digest);
      END;
CREATE TRIGGER gc_history_text_refs AFTER DELETE ON history_text_refs BEGIN
        DELETE FROM session_text_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM message_text_refs WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM history_text_refs WHERE digest = OLD.digest);
      END;
CREATE TABLE workbench_format(storage TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
CREATE INDEX idx_messages_history_identity
      ON messages(session_id, history_sequence, id, role, is_complete);
CREATE INDEX idx_messages_visible_history
      ON messages(session_id, history_sequence)
      WHERE role <> 'tool' AND NOT (
  CASE WHEN role <> 'assistant' THEN 0 WHEN json_valid(metadata) THEN COALESCE(
    json_extract(metadata, '$.harnessCoreMessageV1.modelVisibility') = 'history_only'
    AND json_type(metadata, '$.harnessCoreMessageV1.metadata.harnessNestedToolV1.parentCallId') = 'text'
    AND length(json_extract(metadata, '$.harnessCoreMessageV1.metadata.harnessNestedToolV1.parentCallId')) > 0
    AND json_type(metadata, '$.harnessCoreMessageV1.metadata.harnessNestedToolV1.modelTurn') = 'integer'
    AND json_extract(metadata, '$.harnessCoreMessageV1.metadata.harnessNestedToolV1.modelTurn') > 0,
  0) ELSE 0 END
);
CREATE INDEX idx_messages_latest_user
      ON messages(session_id, history_sequence DESC)
      WHERE role = 'user';
CREATE INDEX idx_messages_interrupted_assistant
      ON messages(session_id)
      WHERE role = 'assistant' AND is_complete = 0;
CREATE INDEX idx_sessions_trashed_at
      ON sessions(json_extract(metadata, '$.trashedAt') DESC)
      WHERE
  CASE
    WHEN json_valid(metadata)
    THEN COALESCE(
      json_extract(metadata, '$.trashKind') = 'session'
        AND json_type(metadata, '$.trashedAt') = 'text',
      0
    )
    ELSE 0
  END
;
CREATE INDEX idx_sessions_trash_item_id
      ON sessions(json_extract(metadata, '$.trashItemId'))
      WHERE
  CASE
    WHEN json_valid(metadata)
    THEN COALESCE(
      json_extract(metadata, '$.trashKind') = 'session'
        AND json_type(metadata, '$.trashedAt') = 'text',
      0
    )
    ELSE 0
  END
;
CREATE INDEX idx_sessions_missing_web_search_exec
      ON sessions(id)
      WHERE
  metadata IS NULL OR (
    CASE
      WHEN json_valid(metadata)
      THEN json_type(metadata, '$.webSearchExecution') IS NULL
      ELSE 0
    END
  )
;
CREATE TABLE hbs_harness_core_session_state (
    session_id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1
      CHECK (schema_version = 1),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    model_id TEXT,
    system_prompt TEXT,
    metadata_json TEXT,
    system_prompt_cache_prefix_length INTEGER,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
CREATE TABLE hbs_harness_core_turns (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal >= 0),
    status TEXT NOT NULL CHECK (
      status IN ('running', 'completed', 'failed', 'cancelled')
    ),
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= started_at),
    input_message_id TEXT NOT NULL,
    runtime_id TEXT,
    model_id TEXT,
    error_json TEXT,
    assistant_message_id TEXT,
    assistant_metadata_json TEXT,
    outcome_json TEXT,
    sampling_checkpoint_json TEXT,
    retry_of TEXT,
    pending_assistant_json TEXT,
    continuation_of TEXT,
    steering_message_ids_json TEXT,
    PRIMARY KEY (session_id, turn_id),
    UNIQUE (session_id, turn_ordinal),
    FOREIGN KEY (session_id)
      REFERENCES hbs_harness_core_session_state(session_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, input_message_id)
      REFERENCES messages(session_id, id) ON DELETE NO ACTION
  );
CREATE TABLE hbs_harness_core_turn_outputs (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    output_ordinal INTEGER NOT NULL CHECK (output_ordinal >= 0),
    message_id TEXT NOT NULL,
    PRIMARY KEY (session_id, turn_id, output_ordinal),
    UNIQUE (session_id, message_id),
    FOREIGN KEY (session_id, turn_id)
      REFERENCES hbs_harness_core_turns(session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, message_id)
      REFERENCES messages(session_id, id) ON DELETE NO ACTION
  );
CREATE TABLE hbs_harness_core_context_checkpoints (
    session_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    checkpoint_ordinal INTEGER NOT NULL CHECK (checkpoint_ordinal >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    source_message_count INTEGER NOT NULL CHECK (source_message_count >= 0),
    source_message_ids_json TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    estimated_tokens_before INTEGER NOT NULL CHECK (estimated_tokens_before >= 0),
    estimated_tokens_after INTEGER NOT NULL CHECK (estimated_tokens_after >= 0),
    metadata_json TEXT,
    PRIMARY KEY (session_id, checkpoint_id),
    UNIQUE (session_id, checkpoint_ordinal),
    FOREIGN KEY (session_id)
      REFERENCES hbs_harness_core_session_state(session_id) ON DELETE CASCADE
  );
CREATE INDEX idx_hbs_harness_core_turns_status_session
    ON hbs_harness_core_turns(status, session_id);
CREATE TABLE hbs_core_checkpoint_read_proof_payloads (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    checkpoint_id TEXT NOT NULL, source_message_count INTEGER NOT NULL, prefix_json TEXT NOT NULL
  );
CREATE TABLE hbs_core_checkpoint_read_proofs (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    valid INTEGER NOT NULL,
    schema_cookie INTEGER NOT NULL,
    core_revision INTEGER NOT NULL,
    history_revision INTEGER NOT NULL,
    next_sequence INTEGER NOT NULL,
    visible_message_count INTEGER NOT NULL,
    rollout_id TEXT NOT NULL,
    end_ordinal_exclusive INTEGER NOT NULL,
    checkpoint_id TEXT NOT NULL,
    source_message_count INTEGER NOT NULL
  ) WITHOUT ROWID;
CREATE INDEX idx_hbs_checkpoint_valid_session
    ON hbs_core_checkpoint_read_proofs(CAST(session_id AS TEXT)) WHERE valid = 1;
CREATE TRIGGER hbs_checkpoint_proof_messages_insert BEFORE INSERT ON messages
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_messages_update BEFORE UPDATE ON messages
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_messages_delete BEFORE DELETE ON messages
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_heads_insert BEFORE INSERT ON session_history_heads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_heads_update BEFORE UPDATE ON session_history_heads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_heads_delete BEFORE DELETE ON session_history_heads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_context_compaction_session_history_state_insert BEFORE INSERT ON context_compaction_session_history_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_context_compaction_session_history_state_update BEFORE UPDATE ON context_compaction_session_history_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_context_compaction_session_history_state_delete BEFORE DELETE ON context_compaction_session_history_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_session_state_insert BEFORE INSERT ON hbs_harness_core_session_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_session_state_update BEFORE UPDATE ON hbs_harness_core_session_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_session_state_delete BEFORE DELETE ON hbs_harness_core_session_state
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turns_insert BEFORE INSERT ON hbs_harness_core_turns
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turns_update BEFORE UPDATE ON hbs_harness_core_turns
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turns_delete BEFORE DELETE ON hbs_harness_core_turns
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turn_outputs_insert BEFORE INSERT ON hbs_harness_core_turn_outputs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turn_outputs_update BEFORE UPDATE ON hbs_harness_core_turn_outputs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_turn_outputs_delete BEFORE DELETE ON hbs_harness_core_turn_outputs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_context_checkpoints_insert BEFORE INSERT ON hbs_harness_core_context_checkpoints
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_context_checkpoints_update BEFORE UPDATE ON hbs_harness_core_context_checkpoints
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_harness_core_context_checkpoints_delete BEFORE DELETE ON hbs_harness_core_context_checkpoints
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_message_image_refs_insert BEFORE INSERT ON message_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.owner)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.owner); END;
CREATE TRIGGER hbs_checkpoint_proof_message_image_refs_update BEFORE UPDATE ON message_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.owner, NEW.owner))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.owner, NEW.owner)); END;
CREATE TRIGGER hbs_checkpoint_proof_message_image_refs_delete BEFORE DELETE ON message_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.owner)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.owner); END;
CREATE TRIGGER hbs_checkpoint_proof_message_text_refs_insert BEFORE INSERT ON message_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.owner)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.owner); END;
CREATE TRIGGER hbs_checkpoint_proof_message_text_refs_update BEFORE UPDATE ON message_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.owner, NEW.owner))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.owner, NEW.owner)); END;
CREATE TRIGGER hbs_checkpoint_proof_message_text_refs_delete BEFORE DELETE ON message_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.owner)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.owner); END;
CREATE TRIGGER hbs_checkpoint_proof_sessions_insert BEFORE INSERT ON sessions
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = NEW.id); END;
CREATE TRIGGER hbs_checkpoint_proof_sessions_update BEFORE UPDATE ON sessions
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.id, NEW.id) AND (
  OLD.id IS NOT NEW.id OR OLD.message_count IS NOT NEW.message_count OR CASE
    WHEN OLD.metadata IS NEW.metadata THEN 0
    WHEN json_valid(OLD.metadata) <> 1 OR json_valid(NEW.metadata) <> 1 THEN 1
    WHEN json_type(OLD.metadata) <> 'object' OR json_type(NEW.metadata) <> 'object' THEN 1
    ELSE json_extract(OLD.metadata, '$.harnessSessionTranscriptOwnerV1')
        IS NOT json_extract(NEW.metadata, '$.harnessSessionTranscriptOwnerV1')
      OR json_extract(OLD.metadata, '$.hbsHarnessCoreSessionProfileV1')
        IS NOT json_extract(NEW.metadata, '$.hbsHarnessCoreSessionProfileV1')
      OR EXISTS (SELECT 1 FROM json_each(OLD.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
      OR EXISTS (SELECT 1 FROM json_each(NEW.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
  END
))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (OLD.id, NEW.id) AND (
  OLD.id IS NOT NEW.id OR OLD.message_count IS NOT NEW.message_count OR CASE
    WHEN OLD.metadata IS NEW.metadata THEN 0
    WHEN json_valid(OLD.metadata) <> 1 OR json_valid(NEW.metadata) <> 1 THEN 1
    WHEN json_type(OLD.metadata) <> 'object' OR json_type(NEW.metadata) <> 'object' THEN 1
    ELSE json_extract(OLD.metadata, '$.harnessSessionTranscriptOwnerV1')
        IS NOT json_extract(NEW.metadata, '$.harnessSessionTranscriptOwnerV1')
      OR json_extract(OLD.metadata, '$.hbsHarnessCoreSessionProfileV1')
        IS NOT json_extract(NEW.metadata, '$.hbsHarnessCoreSessionProfileV1')
      OR EXISTS (SELECT 1 FROM json_each(OLD.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
      OR EXISTS (SELECT 1 FROM json_each(NEW.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
  END
)); END;
CREATE TRIGGER hbs_checkpoint_proof_sessions_delete BEFORE DELETE ON sessions
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = OLD.id); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_entries_insert BEFORE INSERT ON session_history_entries
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) = (
  SELECT session_id FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id
) OR EXISTS (SELECT 1 FROM session_history_entries
  WHERE rollout_id = NEW.rollout_id AND entry_ordinal >= NEW.entry_ordinal))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) = (
  SELECT session_id FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id
) OR EXISTS (SELECT 1 FROM session_history_entries
  WHERE rollout_id = NEW.rollout_id AND entry_ordinal >= NEW.entry_ordinal)); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_entries_update BEFORE UPDATE ON session_history_entries
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_entries_delete BEFORE DELETE ON session_history_entries
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_rollouts_insert BEFORE INSERT ON session_history_rollouts
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_rollouts_update BEFORE UPDATE ON session_history_rollouts
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_history_rollouts_delete BEFORE DELETE ON session_history_rollouts
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_history_image_refs_insert BEFORE INSERT ON history_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
)); END;
CREATE TRIGGER hbs_checkpoint_proof_history_image_refs_update BEFORE UPDATE ON history_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_history_image_refs_delete BEFORE DELETE ON history_image_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_image_blobs_insert BEFORE INSERT ON session_image_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_image_blobs
  WHERE digest = NEW.digest AND bytes IS NOT NEW.bytes))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_image_blobs
  WHERE digest = NEW.digest AND bytes IS NOT NEW.bytes)); END;
CREATE TRIGGER hbs_checkpoint_proof_session_image_blobs_update BEFORE UPDATE ON session_image_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_image_blobs_delete BEFORE DELETE ON session_image_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_history_text_refs_insert BEFORE INSERT ON history_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (CAST(session_id AS TEXT) IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
)); END;
CREATE TRIGGER hbs_checkpoint_proof_history_text_refs_update BEFORE UPDATE ON history_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_history_text_refs_delete BEFORE DELETE ON history_text_refs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_text_blobs_insert BEFORE INSERT ON session_text_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_text_blobs
  WHERE digest = NEW.digest AND (encoding IS NOT NEW.encoding OR raw_byte_length IS NOT NEW.raw_byte_length OR bytes IS NOT NEW.bytes)))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (EXISTS (SELECT 1 FROM session_text_blobs
  WHERE digest = NEW.digest AND (encoding IS NOT NEW.encoding OR raw_byte_length IS NOT NEW.raw_byte_length OR bytes IS NOT NEW.bytes))); END;
CREATE TRIGGER hbs_checkpoint_proof_session_text_blobs_update BEFORE UPDATE ON session_text_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_session_text_blobs_delete BEFORE DELETE ON session_text_blobs
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (1)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (1); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_core_checkpoint_read_proof_payloads_insert BEFORE INSERT ON hbs_core_checkpoint_read_proof_payloads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (session_id = NEW.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (session_id = NEW.session_id); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_core_checkpoint_read_proof_payloads_update BEFORE UPDATE ON hbs_core_checkpoint_read_proof_payloads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (session_id IN (OLD.session_id, NEW.session_id))) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (session_id IN (OLD.session_id, NEW.session_id)); END;
CREATE TRIGGER hbs_checkpoint_proof_hbs_core_checkpoint_read_proof_payloads_delete BEFORE DELETE ON hbs_core_checkpoint_read_proof_payloads
    WHEN EXISTS (SELECT 1 FROM hbs_core_checkpoint_read_proofs WHERE valid = 1 AND (session_id = OLD.session_id)) BEGIN
    UPDATE hbs_core_checkpoint_read_proofs SET valid = 0 WHERE valid = 1 AND (session_id = OLD.session_id); END;
CREATE TABLE session_history_plain_pairs (
        message_row INTEGER PRIMARY KEY, entry_row INTEGER NOT NULL UNIQUE, schema_cookie INTEGER NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, text_size INTEGER NOT NULL, text_row INTEGER,
        message_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL
      );
CREATE INDEX idx_plain_pair_size ON session_history_plain_pairs(session_id,text_size);
CREATE INDEX idx_plain_text_source ON session_history_plain_pairs(text_row) WHERE text_row IS NOT NULL;
CREATE INDEX idx_plain_pair_cookie ON session_history_plain_pairs(schema_cookie);
CREATE TRIGGER verify_plain_pair BEFORE INSERT ON session_history_plain_pairs
  WHEN NOT EXISTS (
    SELECT 1 FROM messages m JOIN session_history_entries e ON e.rowid = NEW.entry_row
    WHERE m.rowid = NEW.message_row AND m.session_id=NEW.session_id AND m.id=NEW.message_id
      AND m.timestamp=NEW.created_at AND m.role=NEW.role AND m.role IN ('user','assistant') AND m.is_complete = 1
  AND m.backend_type IS NULL AND m.model_id IS NULL AND m.model_label IS NULL AND m.provider_label IS NULL
  AND m.thinking IS NULL AND m.agent_name IS NULL AND m.segments IS NULL AND m.tool_calls IS NULL
  AND m.attachments IS NULL AND m.history_sequence = e.entry_ordinal + 1
  AND e.item_kind = 'message_snapshot_v2'
  AND e.history_sequence = m.history_sequence AND e.message_id = m.id
  AND CASE WHEN typeof(m.content) = 'text' AND typeof(m.id) = 'text'
    AND typeof(m.timestamp) = 'integer' AND typeof(m.metadata) = 'text' THEN
    m.metadata = json_object('harnessCoreMessageV1',json_object('schemaVersion',1,
      'content',json_array(json_object('type','text','text',m.content))))
    AND e.payload_json = json_object('schemaVersion',2,'message',json_object(
      'id',m.id,'role',m.role,'content',m.content,'backendType',NULL,'modelId',NULL,'modelLabel',NULL,
      'providerLabel',NULL,'thinking',NULL,'timestamp',m.timestamp,'historySequence',m.history_sequence,
      'isComplete',json('true'),'agentName',NULL,'segments',NULL,'toolCalls',NULL,'attachments',NULL,'metadata',m.metadata))
  END
      AND (NEW.text_row IS NULL OR EXISTS (SELECT 1 FROM messages t WHERE t.rowid=NEW.text_row
        AND t.session_id=m.session_id AND t.content=m.content))
  ) BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER immutable_plain_pair BEFORE UPDATE ON session_history_plain_pairs BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER invalidate_plain_message_row_INSERT AFTER INSERT ON messages
      BEGIN DELETE FROM session_history_plain_pairs WHERE message_row IN (NEW.rowid) OR text_row IN (NEW.rowid); END;
CREATE TRIGGER invalidate_plain_message_row_UPDATE AFTER UPDATE ON messages
      BEGIN DELETE FROM session_history_plain_pairs WHERE message_row IN (OLD.rowid, NEW.rowid) OR text_row IN (OLD.rowid, NEW.rowid); END;
CREATE TRIGGER invalidate_plain_message_row_DELETE AFTER DELETE ON messages
      BEGIN DELETE FROM session_history_plain_pairs WHERE message_row IN (OLD.rowid) OR text_row IN (OLD.rowid); END;
CREATE TRIGGER invalidate_plain_entry_row_INSERT AFTER INSERT ON session_history_entries
      BEGIN DELETE FROM session_history_plain_pairs WHERE entry_row IN (NEW.rowid); END;
CREATE TRIGGER invalidate_plain_entry_row_UPDATE AFTER UPDATE ON session_history_entries
      BEGIN DELETE FROM session_history_plain_pairs WHERE entry_row IN (OLD.rowid, NEW.rowid); END;
CREATE TRIGGER invalidate_plain_entry_row_DELETE AFTER DELETE ON session_history_entries
      BEGIN DELETE FROM session_history_plain_pairs WHERE entry_row IN (OLD.rowid); END;
CREATE TRIGGER replace_plain_message_row_INSERT BEFORE INSERT ON messages WHEN EXISTS (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence))
      BEGIN DELETE FROM session_history_plain_pairs WHERE message_row IN (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence)) OR text_row IN (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence)); END;
CREATE TRIGGER replace_plain_entry_row_INSERT BEFORE INSERT ON session_history_entries WHEN EXISTS (SELECT rowid FROM session_history_entries WHERE rollout_id=NEW.rollout_id AND entry_ordinal=NEW.entry_ordinal)
      BEGIN DELETE FROM session_history_plain_pairs WHERE entry_row IN (SELECT rowid FROM session_history_entries WHERE rollout_id=NEW.rollout_id AND entry_ordinal=NEW.entry_ordinal); END;
CREATE TRIGGER replace_plain_message_row_UPDATE BEFORE UPDATE ON messages WHEN EXISTS (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence) AND rowid<>OLD.rowid)
      BEGIN DELETE FROM session_history_plain_pairs WHERE message_row IN (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence) AND rowid<>OLD.rowid) OR text_row IN (SELECT rowid FROM messages WHERE session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence) AND rowid<>OLD.rowid); END;
CREATE TRIGGER replace_plain_entry_row_UPDATE BEFORE UPDATE ON session_history_entries WHEN EXISTS (SELECT rowid FROM session_history_entries WHERE rollout_id=NEW.rollout_id AND entry_ordinal=NEW.entry_ordinal AND rowid<>OLD.rowid)
      BEGIN DELETE FROM session_history_plain_pairs WHERE entry_row IN (SELECT rowid FROM session_history_entries WHERE rollout_id=NEW.rollout_id AND entry_ordinal=NEW.entry_ordinal AND rowid<>OLD.rowid); END;
INSERT INTO sessions VALUES('release-fixture','Previous workbench',1,15,5,'{"futureField":{"sample":true},"hbsHarnessCoreSessionProfileV1":"core_v1","harnessSessionTranscriptOwnerV1":{"schemaVersion":1,"owner":"core_v1"}}');
INSERT INTO session_security_instances VALUES('release-fixture','8411d5dc61544a09d95186a97a71f364');
INSERT INTO messages VALUES('u1','release-fixture','user','archived',NULL,NULL,NULL,NULL,NULL,10,1,1,NULL,NULL,NULL,NULL,'{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":"archived"}]}}');
INSERT INTO messages VALUES('a1','release-fixture','assistant','old answer',NULL,NULL,NULL,NULL,NULL,11,2,1,NULL,NULL,NULL,NULL,'{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":"old answer"}]}}');
INSERT INTO messages VALUES('u2','release-fixture','user','question',NULL,NULL,NULL,NULL,NULL,12,3,1,NULL,NULL,NULL,NULL,'{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":"question"}]}}');
INSERT INTO messages VALUES('call','release-fixture','assistant','',NULL,NULL,NULL,NULL,NULL,13,4,1,NULL,NULL,'[{"id":"c1","name":"view_image","arguments":{},"argumentsJson":"{}","status":"completed","result":""}]','[{"type":"image","name":"image-2","mimeType":"image/png","content":""}]','{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":""}],"toolCalls":[{"id":"c1","name":"view_image","arguments":{},"argumentsJson":"{}"}]},"hbsStoredImageSlotsV1":[["attachments",0,"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"]],"hbsStoredTextSlotsV1":{"tc":[[0,"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4"]]}}');
INSERT INTO messages VALUES('result','release-fixture','tool','',NULL,NULL,NULL,NULL,NULL,14,5,1,NULL,NULL,NULL,'[{"type":"image","name":"image-2","mimeType":"image/png","content":""}]','{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":""},{"type":"image","source":{"type":"base64","mediaType":"image/png","data":""}}],"toolResult":{"callId":"c1","toolName":"view_image","status":"completed","isError":false}},"hbsStoredImageSlotsV1":[["content",1,"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"],["attachments",0,"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"]],"hbsStoredTextSlotsV1":{"c":"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4","mc":[[0,"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4"]]}}');
INSERT INTO messages VALUES('final','release-fixture','assistant','done',NULL,NULL,NULL,NULL,NULL,15,6,1,NULL,NULL,NULL,NULL,'{"harnessCoreMessageV1":{"schemaVersion":1,"content":[{"type":"text","text":"done"}]}}');
INSERT INTO context_compaction_session_history_state VALUES('release-fixture',1,7);
INSERT INTO session_history_rollouts VALUES('516e1a10-31f8-4eca-b272-a49b29eac192','release-fixture',NULL,NULL,NULL,'initial',NULL,NULL,NULL,3,1,NULL);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',0,'u1',1,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"u1","role":"user","content":"archived","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":10,"historySequence":1,"isComplete":true,"agentName":null,"segments":null,"toolCalls":null,"attachments":null,"metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"archived\"}]}}"}}',1797232147526);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',1,'a1',2,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"a1","role":"assistant","content":"old answer","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":11,"historySequence":2,"isComplete":true,"agentName":null,"segments":null,"toolCalls":null,"attachments":null,"metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"old answer\"}]}}"}}',1797232147528);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',2,'u2',3,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"u2","role":"user","content":"question","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":12,"historySequence":3,"isComplete":true,"agentName":null,"segments":null,"toolCalls":null,"attachments":null,"metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"question\"}]}}"}}',1797232147528);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',3,'call',4,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"call","role":"assistant","content":"","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":13,"historySequence":4,"isComplete":true,"agentName":null,"segments":null,"toolCalls":"[{\"id\":\"c1\",\"name\":\"view_image\",\"arguments\":{},\"argumentsJson\":\"{}\",\"status\":\"pending\"}]","attachments":null,"metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"\"}],\"toolCalls\":[{\"id\":\"c1\",\"name\":\"view_image\",\"arguments\":{},\"argumentsJson\":\"{}\"}]}}"}}',1797232147529);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',4,'result',5,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"result","role":"tool","content":"","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":14,"historySequence":5,"isComplete":true,"agentName":null,"segments":null,"toolCalls":null,"attachments":"[{\"type\":\"image\",\"name\":\"image-2\",\"mimeType\":\"image/png\",\"content\":\"\"}]","metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"\"},{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"\"}}],\"toolResult\":{\"callId\":\"c1\",\"toolName\":\"view_image\",\"status\":\"completed\",\"isError\":false}},\"hbsStoredImageSlotsV1\":[[\"content\",1,\"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460\"],[\"attachments\",0,\"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460\"]],\"hbsStoredTextSlotsV1\":{\"c\":\"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4\",\"mc\":[[0,\"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4\"]]}}"}}',1797232147529);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',5,'call',4,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"call","role":"assistant","content":"","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":13,"historySequence":4,"isComplete":true,"agentName":null,"segments":null,"toolCalls":"[{\"id\":\"c1\",\"name\":\"view_image\",\"arguments\":{},\"argumentsJson\":\"{}\",\"status\":\"completed\",\"result\":\"\"}]","attachments":"[{\"type\":\"image\",\"name\":\"image-2\",\"mimeType\":\"image/png\",\"content\":\"\"}]","metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"\"}],\"toolCalls\":[{\"id\":\"c1\",\"name\":\"view_image\",\"arguments\":{},\"argumentsJson\":\"{}\"}]},\"hbsStoredImageSlotsV1\":[[\"attachments\",0,\"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460\"]],\"hbsStoredTextSlotsV1\":{\"tc\":[[0,\"354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4\"]]}}"}}',1797232147533);
INSERT INTO session_history_entries VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',6,'final',6,'message_snapshot_v2','{"schemaVersion":2,"message":{"id":"final","role":"assistant","content":"done","backendType":null,"modelId":null,"modelLabel":null,"providerLabel":null,"thinking":null,"timestamp":15,"historySequence":6,"isComplete":true,"agentName":null,"segments":null,"toolCalls":null,"attachments":null,"metadata":"{\"harnessCoreMessageV1\":{\"schemaVersion\":1,\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}"}}',1797232147534);
INSERT INTO session_history_heads VALUES('release-fixture','516e1a10-31f8-4eca-b272-a49b29eac192',1797232147534);
INSERT INTO session_image_blobs VALUES('431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460',X'89504E470D0A1A0A0000000D4948445200000001000000010804000000B51C0C020000000B4944415478DA6364F80F00010501012718E3660000000049454E44AE426082');
INSERT INTO message_image_refs VALUES('release-fixture','call','431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460');
INSERT INTO message_image_refs VALUES('release-fixture','result','431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460');
INSERT INTO history_image_refs VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',4,'431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460');
INSERT INTO history_image_refs VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',5,'431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460');
INSERT INTO session_text_blobs VALUES('354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4',0,336,X'73746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C742073746F72656420726573756C7420');
INSERT INTO message_text_refs VALUES('release-fixture','call','354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4');
INSERT INTO message_text_refs VALUES('release-fixture','result','354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4');
INSERT INTO history_text_refs VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',4,'354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4');
INSERT INTO history_text_refs VALUES('516e1a10-31f8-4eca-b272-a49b29eac192',5,'354bd93f0f86131b8ebab64831f8400baddea35736458e27dc6ea6f97702deb4');
INSERT INTO workbench_format VALUES('session-ledger');
INSERT INTO hbs_harness_core_session_state VALUES('release-fixture',1,0,1,15,'local',NULL,NULL,NULL);
INSERT INTO hbs_harness_core_turns VALUES('release-fixture','t1',0,'completed',10,11,'u1',NULL,NULL,NULL,'a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO hbs_harness_core_turns VALUES('release-fixture','t2',1,'completed',12,15,'u2',NULL,NULL,NULL,'final',NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO hbs_harness_core_turn_outputs VALUES('release-fixture','t1',0,'a1');
INSERT INTO hbs_harness_core_turn_outputs VALUES('release-fixture','t2',0,'call');
INSERT INTO hbs_harness_core_turn_outputs VALUES('release-fixture','t2',1,'result');
INSERT INTO hbs_harness_core_turn_outputs VALUES('release-fixture','t2',2,'final');
INSERT INTO hbs_harness_core_context_checkpoints VALUES('release-fixture','cp',0,11,2,'["u1","a1"]','[{"type":"text","text":"summary"}]',5,1,NULL);
INSERT INTO hbs_core_checkpoint_read_proof_payloads VALUES('release-fixture','cp',2,'[{"id":"u1","role":"user","createdAt":10,"keys":["id","role","content","createdAt"],"modelVisible":true,"historySequence":1,"digest":"1fe0515ef8b8d0724551a1f7c90f944e9a76110fcb359bded30699ae1dc3e1f0","branchProjection":{"digest":"1e17015fe4f40702e0517561771f33730d7bbf0c2ecf7c6520ec190fa299ce3c","preview":"archived","rolloutId":"516e1a10-31f8-4eca-b272-a49b29eac192","entryOrdinal":0,"eligible":true,"hasToolCalls":false}},{"id":"a1","role":"assistant","createdAt":11,"keys":["id","role","content","createdAt"],"modelVisible":true,"historySequence":2,"digest":"3f6f55a65ac60a031ce3a952fa64aa234ad153b47306caa905a08555b4423f49","branchProjection":{"digest":"8d734b746d3e41606192c30d885d380e2308efec340102d39a5be4c6f62f6fb0","preview":"old answer","rolloutId":"516e1a10-31f8-4eca-b272-a49b29eac192","entryOrdinal":1,"eligible":true,"hasToolCalls":false}}]');
INSERT INTO hbs_core_checkpoint_read_proofs VALUES('release-fixture',1,121,0,1,7,5,'516e1a10-31f8-4eca-b272-a49b29eac192',7,'cp',2);
INSERT INTO session_history_plain_pairs VALUES(1,1,121,'release-fixture',8,NULL,'u1','user',10);
INSERT INTO session_history_plain_pairs VALUES(2,2,121,'release-fixture',10,NULL,'a1','assistant',11);
INSERT INTO session_history_plain_pairs VALUES(3,3,121,'release-fixture',8,NULL,'u2','user',12);
COMMIT;

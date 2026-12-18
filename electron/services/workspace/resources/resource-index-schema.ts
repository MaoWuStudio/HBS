// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

const resourceSchema = `
    CREATE TABLE IF NOT EXISTS resource_records (
      resource_id TEXT PRIMARY KEY,
      workspace_id TEXT,
      project_path TEXT,
      relative_path TEXT NOT NULL,
      absolute_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      extension TEXT,
      byte_length INTEGER NOT NULL,
      content_hash TEXT,
      origin TEXT NOT NULL,
      source_of_truth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT,
      deleted_at TEXT,
      metadata TEXT
    );

    CREATE TABLE IF NOT EXISTS derived_artifacts (
      artifact_id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      format TEXT NOT NULL,
      relative_path TEXT,
      absolute_path TEXT,
      byte_length INTEGER,
      content_hash TEXT,
      producer TEXT NOT NULL,
      producer_version TEXT,
      status TEXT NOT NULL,
      summary TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (resource_id) REFERENCES resource_records(resource_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS extraction_jobs (
      job_id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      job_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      request_context TEXT,
      toolchain TEXT,
      input_snapshot TEXT,
      output_artifact_ids TEXT,
      progress REAL,
      message TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (resource_id) REFERENCES resource_records(resource_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS resource_usages (
      usage_id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      owner_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      usage_kind TEXT NOT NULL,
      block_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata TEXT,
      FOREIGN KEY (resource_id) REFERENCES resource_records(resource_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS resource_usage_projections (
      owner_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      PRIMARY KEY (owner_type, owner_id)
    );

    CREATE INDEX IF NOT EXISTS idx_resource_records_workspace
      ON resource_records(workspace_id);

    CREATE INDEX IF NOT EXISTS idx_resource_records_project_path
      ON resource_records(project_path);

    CREATE INDEX IF NOT EXISTS idx_resource_records_relative_path
      ON resource_records(relative_path);

    CREATE INDEX IF NOT EXISTS idx_resource_records_kind
      ON resource_records(kind);

    CREATE INDEX IF NOT EXISTS idx_resource_records_origin
      ON resource_records(origin);

    CREATE INDEX IF NOT EXISTS idx_resource_records_absolute_path
      ON resource_records(absolute_path);

    CREATE INDEX IF NOT EXISTS idx_derived_artifacts_resource
      ON derived_artifacts(resource_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_derived_artifacts_kind
      ON derived_artifacts(kind, status);

    CREATE INDEX IF NOT EXISTS idx_extraction_jobs_resource
      ON extraction_jobs(resource_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_extraction_jobs_status
      ON extraction_jobs(status, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_extraction_jobs_kind
      ON extraction_jobs(job_kind, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_resource_usages_resource
      ON resource_usages(resource_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_resource_usages_owner
      ON resource_usages(owner_type, owner_id);

    CREATE INDEX IF NOT EXISTS idx_resource_usages_owner_block
      ON resource_usages(owner_type, owner_id, block_id);
`

// Each file observation asks for the store. Recheck schema changes, not all
// resource-table/index definitions, on a connection that already initialized them.
const installed = new WeakMap<Database.Database, number>()
const schemaVersion = (database: Database.Database) => Number(database.pragma('main.schema_version', { simple: true }))

export function ensureResourceIndexSchema(database: Database.Database): void {
  const version = schemaVersion(database)
  if (installed.get(database) === version) return
  database.exec(resourceSchema)
  // Do not acquire a writer lock just to certify an existing schema. If this
  // call created anything, or another writer changed the schema during the
  // check, the next acquisition confirms the new cookie. An outer transaction
  // may still roll back its DDL and must never publish a connection-wide proof.
  if (!database.inTransaction && schemaVersion(database) === version) installed.set(database, version)
}

// SPDX-License-Identifier: MPL-2.0
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { id } from '../contracts/schema.ts'

const schema = `
  CREATE TABLE projects (
    projectId TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE assets (
    projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, assetId TEXT NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY (projectId, assetId)
  ) STRICT;
  CREATE TABLE fact_indexes (
    projectId TEXT NOT NULL, assetId TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (projectId, assetId),
    FOREIGN KEY (projectId, assetId) REFERENCES assets ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE edit_intents (
    projectId TEXT PRIMARY KEY REFERENCES projects ON DELETE CASCADE, data TEXT NOT NULL
  ) STRICT;
  CREATE TABLE direct_edits (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
    editId TEXT NOT NULL, pathKey TEXT NOT NULL, targetLabel TEXT NOT NULL, timecodeLabel TEXT NOT NULL,
    fromValue TEXT NOT NULL, toValue TEXT NOT NULL, fromLabel TEXT NOT NULL, toLabel TEXT NOT NULL,
    createdAt INTEGER NOT NULL, UNIQUE(projectId, editId)
  ) STRICT;
  CREATE INDEX edits_path ON direct_edits(projectId, pathKey, seq);
  CREATE TABLE turn_snapshots (
    projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, turnId TEXT NOT NULL, summary TEXT NOT NULL,
    beforeIntentJson TEXT NOT NULL, afterIntentJson TEXT NOT NULL, rolledBack INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(projectId, turnId)
  ) STRICT;
  CREATE TABLE intent_capsules (
    capsuleId TEXT NOT NULL, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
    seqNo INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','sent')), data TEXT NOT NULL,
    PRIMARY KEY(projectId, capsuleId)
  ) STRICT;
  CREATE UNIQUE INDEX draft_number ON intent_capsules(projectId, seqNo) WHERE status='draft';
  CREATE TABLE async_jobs (
    jobId TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, kind TEXT NOT NULL,
    status TEXT NOT NULL, progressPct REAL NOT NULL DEFAULT 0, stageText TEXT NOT NULL DEFAULT '',
    payloadJson TEXT NOT NULL, resultJson TEXT, errorMessage TEXT, cancelRequested INTEGER NOT NULL DEFAULT 0,
    updatedAt INTEGER NOT NULL, ownerPid INTEGER, ownerToken TEXT
  ) STRICT;
  CREATE INDEX jobs_project_status ON async_jobs(projectId, status);
`

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function requiredRow(db: DatabaseSync, sql: string, ...params: SQLInputValue[]) {
  const row = db.prepare(sql).get(...params)
  if (!row) throw new Error('记录不存在')
  return row
}

export function openDatabase(path: unknown) {
  const db = new DatabaseSync(id.parse(path))
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
    transaction(db, () => {
      const { user_version: version } = requiredRow(db, 'PRAGMA user_version')
      if (version === 0) {
        db.exec(schema)
        db.exec('PRAGMA user_version = 1')
      } else if (version !== 1) {
        throw new Error('无法识别的视频项目数据库版本')
      }
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

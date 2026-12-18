// SPDX-License-Identifier: MPL-2.0
import { getDb } from '../persistence/database/app-database'

// Shared decisions keep their original IDs and tables even when the optional IM consumer is absent.
export function pluginProposalDatabase(db = getDb()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secretary_extension_decisions(proposal TEXT PRIMARY KEY, installation TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS secretary_extension_decision_owner ON secretary_extension_decisions(installation);
    CREATE TABLE IF NOT EXISTS secretary_work_proposals(
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
      decisionMode TEXT NOT NULL, sourceSession TEXT NOT NULL, sourceTurn TEXT NOT NULL, sourceCall TEXT NOT NULL,
      targetSession TEXT NOT NULL, messageId TEXT, dedupeKey TEXT, title TEXT NOT NULL, summary TEXT NOT NULL,
      recommendedAction TEXT NOT NULL, payload TEXT NOT NULL, outcomeText TEXT, createdAt INTEGER NOT NULL, resolvedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS secretary_work_proposals_target ON secretary_work_proposals(targetSession, messageId);
    CREATE INDEX IF NOT EXISTS secretary_work_proposals_dedupe ON secretary_work_proposals(channel, dedupeKey);
  `)
  return db
}

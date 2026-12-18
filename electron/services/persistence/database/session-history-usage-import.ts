// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

// The history owner should not depend on usage decoding or initiate a migration itself.
const imports = new WeakMap<Database.Database, (sessionId?: string) => void>()

export function registerPendingUsageImport(db: Database.Database, consume: (sessionId?: string) => void) {
  imports.set(db, consume)
  return () => { if (imports.get(db) === consume) imports.delete(db) }
}

export function consumePendingUsageBeforePrune(db: Database.Database, sessionId?: string) {
  const consume = imports.get(db)
  if (!consume) return
  try { db.transaction(() => consume(sessionId))() }
  catch (error) { console.warn('[AgentUsage] Could not retain usage before prune:', error instanceof Error ? error.name : 'unknown') }
}

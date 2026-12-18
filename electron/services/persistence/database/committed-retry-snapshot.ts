// SPDX-License-Identifier: MPL-2.0
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'

// A retryable terminal save has verified both the immutable history and its
// live projection. Keep one disposable read witness per connection.
const lastRetry = new WeakMap<Database.Database, {
  snapshot: WeakRef<HarnessSessionSnapshot>
  stampMatches: (db: Database.Database, sessionId: string) => boolean
}>()

export function rememberCommittedRetrySnapshot(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  stampMatches: (db: Database.Database, sessionId: string) => boolean,
): void {
  const turn = snapshot.turns.at(-1)
  if (!turn?.samplingCheckpoint || !(turn.outcome?.retryable || turn.error?.retryable)) return
  lastRetry.set(database, { snapshot: new WeakRef(snapshot), stampMatches })
}

export function currentCommittedRetrySnapshot(database: Database.Database, sessionId: string): HarnessSessionSnapshot | undefined {
  if (!database.inTransaction) return
  const last = lastRetry.get(database)
  if (!last) return
  const snapshot = last.snapshot.deref()
  return snapshot?.id === sessionId && last.stampMatches(database, sessionId) ? snapshot : undefined
}

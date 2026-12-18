// SPDX-License-Identifier: MPL-2.0
import type { DbSessionHistoryMutationWithSessionResult } from './app-database'
import { getDb } from './app-database'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { recoverInterruptedHbsHarnessCoreSession } from './hbs-harness-core-session-recovery'

/**
 * Explicitly terminalizes turns owned by a previous Core runtime before Main
 * opens chat admission. Recovery uses the Core API and the same HBS storage;
 * it never edits Core tables or the disposable HBS message projection itself.
 */
export async function recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart(): Promise<
  DbSessionHistoryMutationWithSessionResult[]
> {
  const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
  const interruptedSessionIds = await storage.listRunningSessionIds()
  if (interruptedSessionIds.length === 0) return []

  const recoveries: DbSessionHistoryMutationWithSessionResult[] = []
  for (const sessionId of interruptedSessionIds) {
    let recovery: DbSessionHistoryMutationWithSessionResult | null
    try {
      recovery = await recoverInterruptedHbsHarnessCoreSession(sessionId)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      // Product lifecycle gates remain authoritative. A trashed or dedicated
      // Selection-AI session is not ordinary chat and is recovered only after
      // it becomes admissible again.
      if (
        message === 'hbs_harness_core_product_session_trashed'
        || message === 'hbs_harness_core_product_session_reserved'
      ) continue
      // Isolate all per-session exceptions (decode error, count mismatch,
      // damaged image blob, malformed outcomeJson, etc.) so a single damaged
      // session never blocks recovering healthy sessions or registering DB IPC.
      console.error(
        `[Main] Failed to recover interrupted Harness Core session "${sessionId}":`,
        error,
      )
      continue
    }
    if (recovery) recoveries.push(recovery)
  }
  return recoveries
}

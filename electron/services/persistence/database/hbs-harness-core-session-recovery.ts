// SPDX-License-Identifier: MPL-2.0
import {
  createHarnessCore,
  type HarnessModel,
} from '@hongbaoshu/harness-core'

import type { MainSessionOperationOwner } from '../../session-operations/main-session-operation-admission'
import type { DbSessionHistoryMutationWithSessionResult } from './app-database'
import { getDb } from './app-database'
import { readHbsHarnessCoreSessionCommitInDatabase } from './hbs-harness-core-session-history-read'
import { HbsHarnessStorage } from './hbs-harness-storage'

const recoveryOnlyModel: HarnessModel = Object.freeze({
  async *stream() {
    throw new Error('hbs_harness_core_recovery_model_unavailable')
  },
})

export interface RecoverInterruptedHbsHarnessCoreSessionOptions {
  readonly saveOperationOwner?: Extract<MainSessionOperationOwner, 'history_mutation'>
}

/** Recovers one exact Core-owned session and returns its authoritative HBS projection. */
export async function recoverInterruptedHbsHarnessCoreSession(
  sessionId: string,
  options: Readonly<RecoverInterruptedHbsHarnessCoreSessionOptions> = {},
): Promise<DbSessionHistoryMutationWithSessionResult | null> {
  const storage = new HbsHarnessStorage({
    resolveDatabase: getDb,
    ...(options.saveOperationOwner === undefined
      ? {} : { saveOperationOwner: options.saveOperationOwner }),
  })
  let outcome: ReturnType<HbsHarnessStorage['recoverInterruptedFromCheckpoint']> = 'fallback_needed'
  try {
    outcome = storage.recoverInterruptedFromCheckpoint(sessionId)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (
      message === 'hbs_harness_core_product_session_trashed'
      || message === 'hbs_harness_core_product_session_reserved'
    ) throw error
    // Fall back to the full Core recovery path when checkpoint fast-path fails
    // for any session-level reason (decode error, count mismatch, damaged blob, etc.).
  }
  if (outcome === 'clean') return null
  if (outcome === 'fallback_needed') {
    const runtime = createHarnessCore({ model: recoveryOnlyModel, storage })
    if (!await runtime.recoverSession(sessionId)) return null
  }
  const database = getDb()
  try {
    return database.transaction(() => readHbsHarnessCoreSessionCommitInDatabase(database, sessionId, true))()
  } catch (error) {
    if (options.saveOperationOwner === 'history_mutation') throw error
    console.error(
      `[Main] Recovered interrupted Harness Core session "${sessionId}", but failed to build commit projection:`,
      error,
    )
    return null
  }
}

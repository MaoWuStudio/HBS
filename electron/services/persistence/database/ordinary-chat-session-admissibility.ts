// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import {
  getSessionByIdFromDatabase,
  isSessionTrashedMetadata,
  type DbSession,
} from './app-database'

export type OrdinaryChatSessionAdmissibility =
  | Readonly<{ status: 'admissible'; session: DbSession }>
  | Readonly<{ status: 'missing' }>
  | Readonly<{ status: 'trashed'; session: DbSession }>
  | Readonly<{ status: 'selection_ai_reserved'; session: DbSession }>

/**
 * Reads the product-owned session gates used by ordinary chat writers.
 * Callers must decide whether a dedicated owner proof can bypass a reservation.
 */
export function inspectOrdinaryChatSessionAdmissibilityInDatabase(
  database: Database.Database,
  sessionId: string,
): OrdinaryChatSessionAdmissibility {
  if (!database.inTransaction) {
    throw new Error('ordinary_chat_session_admissibility_transaction_required')
  }
  const session = getSessionByIdFromDatabase(database, sessionId)
  if (!session) return { status: 'missing' }
  if (isSessionTrashedMetadata(session.metadata)) {
    return { status: 'trashed', session }
  }
  if (
    session.metadata
    && Object.prototype.hasOwnProperty.call(
      session.metadata,
      SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
    )
  ) {
    return { status: 'selection_ai_reserved', session }
  }
  return { status: 'admissible', session }
}

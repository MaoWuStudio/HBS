// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { patchMainSessionMetadataFieldsInDatabase } from './database/session-metadata-write'
import { assertRendererMutableCanonicalMetadata } from './database/session-mutation-policy'
import type { SessionStateWrite } from './session-state-writer'

const port = parentPort!
const db = new Database(workerData as string, { fileMustExist: true })
db.pragma('foreign_keys = ON')
db.pragma('synchronous = FULL')
let autoCheckpoint: number | undefined

port.on('message', (message: 'close' | { input: SessionStateWrite; walAutoCheckpoint: number }) => {
  if (message === 'close') {
    db.close()
    port.close()
    return
  }
  try {
    const { input, walAutoCheckpoint } = message
    if (autoCheckpoint !== walAutoCheckpoint) {
      if (!Number.isSafeInteger(walAutoCheckpoint) || walAutoCheckpoint < 0) throw new Error('invalid_wal_autocheckpoint')
      db.pragma(`wal_autocheckpoint = ${walAutoCheckpoint}`)
      autoCheckpoint = walAutoCheckpoint
    }
    const result = patchMainSessionMetadataFieldsInDatabase(db, input.sessionId, {
      set: input.set, remove: input.remove,
    }, {
      assertCurrentMetadata: assertRendererMutableCanonicalMetadata,
      touchUpdatedAt: input.touchUpdatedAt,
    })
    // The transaction has committed. Receipt-only updates never copy the row to Main.
    port.postMessage({ result: input.returnMetadata ? result : { updatedAt: result.updatedAt, metadata: null } })
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
})

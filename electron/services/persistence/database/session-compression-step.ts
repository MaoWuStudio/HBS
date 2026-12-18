// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  compressColdSessionTextBlobBatch,
  hasColdCompressibleSessionTextBlobs,
} from './cold-text-compression'

/** Advance one writer transaction per grant, on the connection that owns the store. */
export function createSessionCompressionStep(db: Database.Database) {
  if (!hasColdCompressibleSessionTextBlobs(db)) return
  return (): 'ready' | 'busy' | 'done' => {
    try {
      return compressColdSessionTextBlobBatch(db) ? 'ready' : 'done'
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) return 'busy'
      console.warn('[Database] Text compression deferred', error)
      return 'done'
    }
  }
}

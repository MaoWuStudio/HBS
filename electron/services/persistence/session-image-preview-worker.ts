// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { readSessionImageInDatabase, storeSessionImageThumbnail, type SessionImageReadInput } from './session-image-preview-read-model'
import type { SessionImageBatch } from './session-image-preview-reader'

const db = new Database(workerData as string, { readonly: true, fileMustExist: true })
// Match the main connection's read mapping for large image pages.
db.pragma('mmap_size = 1073741824')
// Keep the snapshot connection read-only. Only this derived-data statement uses
// the writer. A removed source or a legacy inline image leaves no cache row.
let cacheWriter: Database.Database | undefined
function saveThumbnail(digest: string, recipe: string, checksum: string, bytes: Buffer) {
  try {
    cacheWriter ??= new Database(db.name, { fileMustExist: true })
    storeSessionImageThumbnail(db, cacheWriter, digest, recipe, checksum, bytes)
  } catch (error) {
    // A cache write is independent of delivery of the already verified preview.
    console.warn('[Database] Could not retain image thumbnail', error)
  }
}
const port = parentPort!
port.on('message', async ({ id, input }: { id: number; input: SessionImageReadInput | SessionImageBatch }) => {
  try {
    if ('messageIds' in input) {
      const groups = await Promise.all(input.messageIds.map(async messageId => {
        try { return await readSessionImageInDatabase(db, { sessionId: input.sessionId, messageId }) }
        catch { return null } // An unreadable message must not hide its neighbours.
      }))
      port.postMessage({ id, result: { groups } })
    } else port.postMessage({ id, result: await readSessionImageInDatabase(db, input, saveThumbnail) })
  }
  catch (error) { port.postMessage({ id, error: error instanceof Error ? error.message : String(error) }) }
})
port.once('close', () => {
  if (cacheWriter?.open) cacheWriter.close()
  if (db.open) db.close()
})

// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { createRendererHistoryWorkerReader, type HistoryRead } from './renderer-history-read-model'

const database = new Database(workerData as string, { readonly: true, fileMustExist: true })
const port = parentPort!
const read = createRendererHistoryWorkerReader(database)
port.on('message', ({ id, input }: { id: number; input: HistoryRead }) => {
  try { port.postMessage({ id, result: read(input) }) }
  catch (error) { port.postMessage({ id, error: error instanceof Error ? error.message : String(error) }) }
})
port.once('close', () => { if (database.open) database.close() })

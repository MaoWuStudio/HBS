// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { WAL_CHECKPOINT_INTERVAL_MS } from './wal-checkpoint-maintenance'

// This connection never migrates or writes application rows. PASSIVE makes
// progress up to the oldest reader and retries the remaining frames later.
const database = new Database(workerData as string, { fileMustExist: true })
const port = parentPort!
let previousVersion: number | undefined
type Progress = { busy: number; log: number; checkpointed: number }
const progress = database.prepare<[], Progress>('PRAGMA main.wal_checkpoint(NOOP)')
const passive = database.prepare<[], Progress>('PRAGMA main.wal_checkpoint(PASSIVE)')
function checkpoint() {
  const version = database.pragma('data_version', { simple: true }) as number
  if (version === previousVersion) return
  let before = progress.get()
  while (before && before.log > before.checkpointed) {
    const result = passive.get()
    if (!result || result.busy || result.checkpointed !== result.log) return
    // A burst can append more frames while the worker flushes the previous
    // batch. Catch up only while the backlog strictly shrinks. A partial
    // checkpoint (pinned reader) or a restarted WAL ends this pass.
    const after = progress.get()
    if (!after || after.log < result.log) return
    if (after.log - after.checkpointed >= before.log - before.checkpointed) return
    before = after
  }
  if (before && !before.busy && before.checkpointed === before.log) previousVersion = version
}
function run() {
  try { checkpoint() }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || !['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(String(error.code))) throw error
  }
}
run()
const timer = setInterval(run, WAL_CHECKPOINT_INTERVAL_MS)
port.on('message', (message: unknown) => {
  if (message === 'close') port.close()
  else if (message === 'checkpoint') {
    run()
    port.postMessage('checked')
  }
})
port.on('close', () => {
  clearInterval(timer)
  database.close()
})

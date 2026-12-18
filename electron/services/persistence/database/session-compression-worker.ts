// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import { createSessionCompressionStep } from './session-compression-step'

const db = new Database(workerData as string, { fileMustExist: true })
db.pragma('foreign_keys=ON')
db.pragma('synchronous=FULL')
db.pragma('cache_size=-65536')
db.pragma('mmap_size=1073741824')
const port = parentPort!
const advance = createSessionCompressionStep(db)
let closed = false
let autoCheckpoint: number | undefined
function close() {
  if (closed) return
  closed = true
  db.close()
  port.close()
}
function step() {
  if (closed) return
  const result = advance?.() ?? 'done'
  if (result === 'done') { close(); return }
  if (result === 'busy') {
    setTimeout(() => { if (!closed) port.postMessage('ready') }, 50).unref()
    return
  }
  port.postMessage('ready')
}
port.on('message', message => {
  if (message === 'close') close()
  else if (message?.type === 'step' && Number.isSafeInteger(message.walAutoCheckpoint) && message.walAutoCheckpoint >= 0) {
    if (autoCheckpoint !== message.walAutoCheckpoint) {
      db.pragma(`wal_autocheckpoint=${message.walAutoCheckpoint}`)
      autoCheckpoint = message.walAutoCheckpoint
    }
    step()
  }
})
port.postMessage('ready')

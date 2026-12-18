// SPDX-License-Identifier: MPL-2.0
import type { Worker } from 'node:worker_threads'
import type Database from 'better-sqlite3'
import { createSessionCompressionStep } from './session-compression-step'
import { DEFAULT_COLD_TEXT_AGE_MS } from './cold-text-compression'
import { startSqliteWorker } from '../sqlite-worker'

export function scheduleSessionCompression(database: Database.Database): () => Promise<void> | undefined {
  if (database.memory || !database.name) {
    // Private SQLite stores cannot be reopened by a second connection.
    let next: NodeJS.Immediate, retry: NodeJS.Timeout | undefined
    let advance: ReturnType<typeof createSessionCompressionStep>
    const step = () => {
      if (!database.open) return
      advance ??= createSessionCompressionStep(database)
      const result = advance?.() ?? 'done'
      if (result === 'ready') next = setImmediate(step).unref()
      if (result === 'busy') retry = setTimeout(step, 50).unref()
      if (result === 'done') {
        advance = undefined
        retry = setTimeout(step, DEFAULT_COLD_TEXT_AGE_MS).unref()
      }
    }
    next = setImmediate(step).unref()
    return () => { clearImmediate(next); clearTimeout(retry); return undefined }
  }
  let worker: Worker | undefined
  let exited: Promise<void> | undefined
  let closed = false
  const run = () => {
    if (closed || !database.open || worker) return
    try {
      worker = startSqliteWorker(__dirname, 'session-compression-worker', database.name)
      const running = worker
      exited = new Promise(resolve => running.once('exit', () => { worker = undefined; exited = undefined; resolve() }))
      // Require a turn on Main between writer transactions. A worker that
      // immediately reacquires SQLite's lock can starve a synchronous foreground writer.
      worker.on('message', message => {
        if (message === 'ready') setImmediate(() => {
          if (!closed && database.open) worker?.postMessage({
            type: 'step', walAutoCheckpoint: database.pragma('wal_autocheckpoint', { simple: true }),
          })
        }).unref()
      })
      worker.on('error', error => console.warn('[Database] Text compression deferred', error))
      worker.unref()
    } catch (error) { console.warn('[Database] Text compression unavailable', error) }
  }
  // Let new text age into eligibility even if the workbench stays open for days.
  const start = setImmediate(run).unref()
  const periodic = setInterval(run, DEFAULT_COLD_TEXT_AGE_MS).unref()
  return () => {
    closed = true
    clearImmediate(start)
    clearInterval(periodic)
    worker?.ref()
    worker?.postMessage('close')
    return exited
  }
}

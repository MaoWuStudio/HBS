// SPDX-License-Identifier: MPL-2.0
import type { Worker } from 'node:worker_threads'
import type Database from 'better-sqlite3'
import { startSqliteWorker } from '../sqlite-worker'

export const WAL_CHECKPOINT_INTERVAL_MS = 2000

type WalProgress = { log: number; checkpointed: number }
const pressureChecks = new WeakMap<Database.Database, () => void>()

/** Only the outer transaction owner may signal pressure, after COMMIT. */
export function notifyWalCommit(database: Database.Database): void {
  pressureChecks.get(database)?.()
}

/** Maintenance owns checkpoints from the first schema write, including startup migration. */
export function scheduleWalCheckpoints(database: Database.Database): () => Promise<void> | undefined {
  if (database.memory || !database.name) return () => undefined
  const original = database.pragma('wal_autocheckpoint', { simple: true }) as number
  database.pragma('wal_autocheckpoint = 0')
  let worker: Worker | undefined
  let exited: Promise<void> | undefined
  let closed = false
  let pending = false
  let lastRequested = 0
  let progress: Database.Statement<[], WalProgress> | undefined
  const start = () => {
    if (closed || worker || !database.open) return
    try {
      worker = startSqliteWorker(__dirname, 'wal-checkpoint-worker', database.name)
      worker.on('message', (message: unknown) => {
        if (message === 'checked') pending = false
      })
      worker.on('error', error => console.warn('[Database] WAL checkpoint worker failed', error))
      const running = worker
      exited = new Promise(resolve => running.once('exit', () => {
        worker = undefined
        exited = undefined
        pressureChecks.delete(database)
        if (!closed && database.open) database.pragma(`wal_autocheckpoint = ${original}`)
        resolve()
      }))
      worker.unref()
    } catch (error) {
      pressureChecks.delete(database)
      database.pragma(`wal_autocheckpoint = ${original}`)
      console.warn('[Database] WAL checkpoint worker unavailable', error)
    }
  }
  const timer = setTimeout(start, WAL_CHECKPOINT_INTERVAL_MS).unref()
  if (original > 0) pressureChecks.set(database, () => {
    if (pending || !database.open || database.inTransaction) return
    try {
      // NOOP only reads the WAL counters. Reuse SQLite's configured threshold
      // without running a checkpoint or waiting for the worker on this thread.
      progress ??= database.prepare<[], WalProgress>('PRAGMA main.wal_checkpoint(NOOP)')
      const state = progress.get()
      if (!state || state.log < 0) return
      if (state.log < lastRequested || state.log === state.checkpointed) lastRequested = 0
      // A reader can pin older frames. Do not reschedule on each commit.
      if (state.log - Math.max(lastRequested, state.checkpointed) < original) return
      lastRequested = state.log
      if (!worker) {
        clearTimeout(timer)
        start()
      }
      if (worker) {
        worker.postMessage('checkpoint')
        pending = true
      }
    } catch (error) {
      // Maintenance cannot invalidate an already committed save. The periodic
      // worker remains responsible for progress when the probe is unavailable.
      pressureChecks.delete(database)
      console.warn('[Database] WAL pressure notification unavailable', error)
    }
  })
  return () => {
    if (closed) return exited
    closed = true
    pressureChecks.delete(database)
    clearTimeout(timer)
    worker?.ref()
    worker?.postMessage('close')
    return exited
  }
}

// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { MainSessionMetadataFieldPatchResult } from './database/session-metadata-write'
import { notifyWalCommit } from './database/wal-checkpoint-maintenance'
import { startSqliteWorker } from './sqlite-worker'

/** Detached fields only, after the Main-owned session service validates renderer intent. */
export interface SessionStateWrite {
  readonly sessionId: string
  readonly set: Record<string, unknown>
  readonly remove: readonly string[]
  readonly touchUpdatedAt: boolean
  readonly returnMetadata: boolean
}

type Result = MainSessionMetadataFieldPatchResult
type Job = {
  input: SessionStateWrite
  resolve: (result: Result) => void
  reject: (error: Error) => void
}

const writers = new WeakMap<Database.Database, ReturnType<typeof openWriter>>()

function openWriter(db: Database.Database) {
  const worker = startSqliteWorker(__dirname, 'session-state-worker', db.name)
  const queue: Job[] = []
  let closing = false
  let failure: Error | undefined
  const exited = new Promise<void>(resolve => worker.once('exit', () => {
    writers.delete(db)
    fail(new Error('session_state_worker_exited'))
    resolve()
  }))

  function fail(error: Error) {
    // An interrupted COMMIT has an unknown outcome. Never replay it on Main.
    failure = error
    for (const job of queue.splice(0)) job.reject(error)
  }

  // Hand off one transaction at a time. Give Main a turn between write locks
  // and pick up any change to the checkpoint policy on the owning connection.
  function dispatch() {
    if (failure) return
    while (queue.length) {
      try {
        const walAutoCheckpoint = db.pragma('wal_autocheckpoint', { simple: true })
        worker.postMessage({ input: queue[0]!.input, walAutoCheckpoint })
        return
      } catch (error) {
        queue.shift()!.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (closing) worker.postMessage('close')
    else worker.unref()
  }

  worker.once('error', fail)
  worker.once('messageerror', error => { fail(error); void worker.terminate() })
  worker.on('message', (reply: { result: Result } | { error: string }) => {
    const job = queue.shift()
    if (!job) return
    if ('error' in reply) job.reject(new Error(reply.error))
    else {
      notifyWalCommit(db)
      job.resolve(reply.result)
    }
    // Release readers and synchronous mutations waiting on this receipt before
    // letting a later patch take the next lock.
    if (queue.length) setImmediate(dispatch)
    else dispatch()
  })

  return {
    write(input: SessionStateWrite): Promise<Result> {
      if (failure) return Promise.reject(failure)
      if (closing) return Promise.reject(new Error('database_closing'))
      return new Promise((resolve, reject) => {
        worker.ref()
        queue.push({ input, resolve, reject })
        if (queue.length === 1) dispatch()
      })
    },
    close() {
      if (!closing) {
        closing = true
        worker.ref()
        if (!queue.length && !failure) worker.postMessage('close')
      }
      return exited
    },
  }
}

export function writeSessionState(db: Database.Database, input: SessionStateWrite): Promise<Result> {
  if (!db.open || db.memory || !db.name) throw new Error('session_state_worker_requires_open_file')
  let writer = writers.get(db)
  if (!writer) {
    writer = openWriter(db)
    writers.set(db, writer)
  }
  return writer.write(input)
}

export function closeSessionStateWriter(db: Database.Database) {
  return writers.get(db)?.close()
}

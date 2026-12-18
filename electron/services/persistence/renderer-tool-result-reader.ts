// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { Worker } from 'node:worker_threads'
import type { RendererToolResultReadRequest, RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'
import { captureToolResultWitness, currentToolResultWitness, releaseToolResultPages, toolResultLocatorKey } from './renderer-tool-result-pages'
import { readRendererToolResultTextInDatabase } from './renderer-tool-result-readback'
import type { ToolResultWorkerReply, ToolResultWorkerRequest } from './renderer-tool-result-worker'
import { startSqliteWorker } from './sqlite-worker'

interface Reader {
  worker?: Worker
  pending: Map<number, { resolve: (page: RendererToolResultTextPage) => void; reject: (error: Error) => void }>
  views: Map<string, { locator: string }>
}
const readers = new WeakMap<Database.Database, Reader>()
// A released view can already be gone when database shutdown starts. Its
// retiring worker still owns a SQLite connection until the thread exits.
const workerExits = new WeakMap<Database.Database, Map<Worker, Promise<void>>>()
let sequence = 0

function retireReader(db: Database.Database, error = new Error('renderer_tool_result_reader_closed')) {
  const active = readers.get(db)
  if (!active) return
  readers.delete(db)
  for (const pending of active.pending.values()) pending.reject(error)
  active.pending.clear()
  for (const view of active.views.keys()) {
    try { releaseToolResultPages(db, view) } catch (cause) { console.warn('[Database] Tool result view cleanup failed', cause) }
  }
  active.views.clear()
  active.worker?.postMessage('close' satisfies ToolResultWorkerRequest)
}

export function closeToolResultReader(db: Database.Database): Promise<void> | undefined {
  retireReader(db)
  const workers = workerExits.get(db)
  if (!workers?.size) return
  for (const worker of workers.keys()) worker.ref()
  return Promise.all(workers.values()).then(() => undefined)
}

function getReader(db: Database.Database): Reader {
  const existing = readers.get(db)
  if (existing) return existing
  const worker = db.memory || !db.name ? undefined : startSqliteWorker(__dirname, 'renderer-tool-result-worker', db.name)
  const active: Reader = { worker, pending: new Map(), views: new Map() }
  readers.set(db, active)
  if (!worker) return active
  const exits = workerExits.get(db) ?? new Map<Worker, Promise<void>>()
  workerExits.set(db, exits)
  exits.set(worker, new Promise(resolve => worker.once('exit', () => { exits.delete(worker); resolve() })))
  const fail = (error: Error) => { if (readers.get(db) === active) retireReader(db, error) }
  worker.on('error', fail)
  worker.on('messageerror', fail)
  worker.once('exit', code => fail(new Error('renderer_tool_result_worker_exited:' + code)))
  worker.on('message', (reply: ToolResultWorkerReply) => {
    const pending = active.pending.get(reply.id)
    if (!pending) return
    active.pending.delete(reply.id)
    if (!active.pending.size) worker.unref()
    if ('error' in reply) pending.reject(new Error(reply.error))
    else pending.resolve(reply.page)
  })
  worker.unref()
  return active
}

function requestPage(db: Database.Database, active: Reader, request: RendererToolResultReadRequest, view?: string, token?: string) {
  const worker = active.worker
  if (!worker) return db.transaction(() => readRendererToolResultTextInDatabase(db, request))()
  const id = ++sequence
  return new Promise<RendererToolResultTextPage>((resolve, reject) => {
    active.pending.set(id, { resolve, reject })
    worker.ref()
    const message: ToolResultWorkerRequest = { id, request, reader: view, token }
    try { worker.postMessage(message) } catch (error) {
      active.pending.delete(id)
      if (!active.pending.size) worker.unref()
      reject(error)
    }
  })
}

export async function readOpenToolResult(db: Database.Database, request: RendererToolResultReadRequest, view?: string) {
  const active = getReader(db)
  const key = view ?? randomUUID()
  const locator = toolResultLocatorKey(request)
  let opened = active.views.get(key)
  if (!opened || opened.locator !== locator) {
    opened = { locator }
    active.views.set(key, opened)
  }
  const assertOpen = () => {
    if (!db.open || readers.get(db) !== active || active.views.get(key) !== opened) throw new Error('renderer_tool_result_readback_unavailable')
  }
  try {
    const current = db.transaction(() => ({ token: currentToolResultWitness(db, key, request), version: db.pragma('main.data_version', { simple: true }) }))
    const capture = db.transaction(() => ({ token: captureToolResultWitness(db, key, request), version: db.pragma('main.data_version', { simple: true }) }))
    let retried = false
    for (;;) {
      // The normal page path takes only a read snapshot. Only establishing a
      // missing source generation needs a write transaction.
      const known = current()
      const before = known.token ? known : capture.immediate()
      const page = await requestPage(db, active, request, key, before.token)
      assertOpen()
      const after = current()
      if (after.token === before.token && after.version === before.version) return page
      if (retried) {
        // Under continuous cross-connection commits, finish with one verified
        // SQLite snapshot. Incremental I/O has no SQL trigger notification.
        return db.transaction(() => readRendererToolResultTextInDatabase(db, request))()
      }
      retried = true
    }
  } finally {
    if (!view && active.views.get(key) === opened) releaseOpenToolResult(db, key)
    if (!active.views.size && !active.pending.size && readers.get(db) === active) retireReader(db)
  }
}
export function releaseOpenToolResult(db: Database.Database, view: string) {
  const active = readers.get(db)
  if (!active?.views.delete(view)) return
  try { releaseToolResultPages(db, view) } finally {
    if (active.views.size || active.pending.size) active.worker?.postMessage({ release: view } satisfies ToolResultWorkerRequest)
    else retireReader(db)
  }
}

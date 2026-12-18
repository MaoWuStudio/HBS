// SPDX-License-Identifier: MPL-2.0
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type Database from 'better-sqlite3'

const sourceBundles = new Map<string, string>()

/** Packaged workers are sibling entries. Source consumers run the same entry off-thread. */
export function startSqliteWorker(directory: string, entry: string, databasePath: string): Worker {
  const compiled = path.join(directory, entry + '.js')
  if (existsSync(compiled)) return new Worker(compiled, { workerData: databasePath })
  const source = path.join(directory, entry + '.ts')
  let bundle = sourceBundles.get(source)
  if (!bundle) {
    const runtimeRequire = createRequire(source)
    const esbuild = runtimeRequire('esbuild') as typeof import('esbuild')
    bundle = esbuild.buildSync({
      entryPoints: [source], tsconfig: path.resolve(__dirname, '../../../tsconfig.json'),
      bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(source).href) },
      banner: { js: `__filename = ${JSON.stringify(source)}; __dirname = ${JSON.stringify(directory)}; require = require('node:module').createRequire(__filename);` },
    }).outputFiles[0]!.text
    sourceBundles.set(source, bundle)
  }
  return new Worker(bundle, { eval: true, workerData: databasePath })
}

/** A lazy file-backed read connection. The owner awaits close before replacing the database. */
export function createSqliteReadClient<Input, Output>(entry: string) {
  type Pending = { resolve(value: Output): void; reject(error: Error): void }
  type Reader = { worker: Worker; pending: Map<number, Pending>; exited: Promise<void> }
  const readers = new WeakMap<Database.Database, Reader>()
  const closed = new WeakSet<Database.Database>()
  const stopping = new WeakMap<Database.Database, Set<Promise<void>>>()
  let nextId = 0

  function retire(db: Database.Database, reader: Reader, error: Error) {
    if (readers.get(db) !== reader) return
    readers.delete(db)
    for (const request of reader.pending.values()) request.reject(error)
    reader.pending.clear()
    reader.worker.ref()
    void reader.worker.terminate()
  }

  function start(db: Database.Database): Reader {
    if (!db.open || db.memory || !db.name) throw new Error('sqlite_read_worker_requires_open_file')
    const worker = startSqliteWorker(__dirname, entry, db.name)
    const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()))
    const reader: Reader = { worker, pending: new Map(), exited }
    readers.set(db, reader)
    const exits = stopping.get(db) ?? new Set()
    stopping.set(db, exits)
    exits.add(exited)
    void exited.then(() => exits.delete(exited))
    worker.on('message', (reply: { id: number; result: Output } | { id: number; error: string }) => {
      const request = reader.pending.get(reply.id)
      if (!request) return
      reader.pending.delete(reply.id)
      if (!reader.pending.size) worker.unref()
      if ('error' in reply) request.reject(new Error(reply.error))
      else request.resolve(reply.result)
    })
    worker.once('error', error => retire(db, reader, error))
    worker.once('messageerror', error => retire(db, reader, error))
    worker.once('exit', code => retire(db, reader, new Error(entry + '_exited:' + code)))
    return reader
  }

  return {
    async read(db: Database.Database, input: Input): Promise<Output> {
      if (closed.has(db) || !db.open) throw new Error(entry + '_closed')
      const reader = readers.get(db) ?? start(db)
      const id = ++nextId
      return new Promise<Output>((resolve, reject) => {
        reader.pending.set(id, { resolve, reject })
        reader.worker.ref()
        try { reader.worker.postMessage({ id, input }) }
        catch (error) { retire(db, reader, error instanceof Error ? error : new Error(String(error))) }
      })
    },
    close(db: Database.Database) {
      closed.add(db)
      const reader = readers.get(db)
      if (reader) retire(db, reader, new Error(entry + '_closed'))
      const exits = stopping.get(db)
      if (exits?.size) return Promise.all(exits).then(() => undefined)
    },
  }
}

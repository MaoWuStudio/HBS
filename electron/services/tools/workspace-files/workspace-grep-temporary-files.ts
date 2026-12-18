// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { retireStructuredSearchInputDirectory } from './structured-search-input-directory'

/** The Windows flag must be part of the exclusive create, including for a
 * file whose first write never completes. POSIX callers own unlink timing. */
export function createGrepTemporaryFile(filename: string): Promise<fs.promises.FileHandle> {
  let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR
  if (process.platform === 'win32') {
    const temporary: unknown = Reflect.get(fs.constants, 'UV_FS_O_TEMPORARY')
    if (typeof temporary !== 'number' || !temporary) throw new Error('Temporary file flag unavailable')
    flags |= temporary
  }
  return fs.promises.open(filename, flags, 0o600)
}

/** Owns only files this query successfully created. Windows needs the original
 * delete-on-close handle until rg finishes opening and reading the batch. */
export class StructuredSearchInputs {
  private readonly files = new Map<string, fs.promises.FileHandle | undefined>()

  constructor(readonly directory: string) {}

  async create(name: string): Promise<fs.promises.FileHandle> {
    const handle = await createGrepTemporaryFile(path.join(this.directory, name))
    this.files.set(name, handle)
    return handle
  }

  async finishWriting(name: string): Promise<void> {
    if (process.platform !== 'win32') {
      await this.files.get(name)?.close()
      this.files.set(name, undefined)
    }
  }

  async discard(name: string): Promise<void> {
    if (!this.files.has(name)) return
    await this.files.get(name)?.close()
    if (process.platform !== 'win32') {
      this.files.set(name, undefined)
      try { await fs.promises.unlink(path.join(this.directory, name)) }
      // The previous POSIX reader retried exact failed unlinks at batch end
      // and in final cleanup. Keep the name registered for that retry.
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return }
    }
    this.files.delete(name)
  }

  async clear(): Promise<void> {
    const results = await Promise.allSettled(Array.from(this.files.keys(), name => this.discard(name)))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  async close(): Promise<void> {
    try { await this.clear() }
    finally {
      // A Windows reader can keep a name delete-pending until it releases
      // its own handle. Startup retries abandoned empty directories.
      await retireStructuredSearchInputDirectory(this.directory)
    }
  }
}

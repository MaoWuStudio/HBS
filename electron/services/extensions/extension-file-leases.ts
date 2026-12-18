// SPDX-License-Identifier: MPL-2.0
import { constants, promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { dialog, type FileFilter } from 'electron'
import type { HbsPluginFileLease } from '@hongbaoshu/frontend-api/plugin'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'

function objectId(stats: BigIntStats) { return [stats.dev, stats.ino, stats.birthtimeNs].join(':') }

function version(stats: BigIntStats) {
  return [objectId(stats), stats.size, stats.mtimeNs].join(':')
}

interface Lease {
  value: HbsPluginFileLease
  filename: string
  version: string
  nonce: string
  lifetime: AbortController
}

export interface SaveDestination {
  filename: string
  check(): Promise<void>
}

interface Writer {
  destination: SaveDestination
  temporary: string
  temporaryId: string
  handle: FileHandle
  tail: Promise<unknown>
  offset: number
}

function filters(value: unknown): FileFilter[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value)) throw new Error('Invalid file filters.')
  return value.map(filter => {
    if (!filter || typeof filter.name !== 'string' || !Array.isArray(filter.extensions)
      || !filter.extensions.every((ext: unknown) => typeof ext === 'string' && ext.length && !/[\\/]/u.test(ext))) throw new Error('Invalid file filter.')
    return { name: filter.name, extensions: [...filter.extensions] }
  })
}

/** One instance per live document. The native service table is the sole projection containing paths. */
export class ExtensionFileLeases {
  private readonly leases = new Map<string, Lease>()
  private readonly writers = new Map<string, Writer>()

  constructor(private readonly token: string, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => {
      for (const lease of this.leases.values()) lease.lifetime.abort()
      this.leases.clear()
      for (const [id, writer] of this.writers) {
        this.writers.delete(id)
        void writer.tail.finally(() => this.discard(writer)).catch(() => {})
      }
    }, { once: true })
  }

  async grant(paths: unknown, current: () => void) {
    if (!Array.isArray(paths)) throw new Error('Invalid file selection.')
    const pending: Lease[] = []
    for (const item of paths) {
      if (typeof item !== 'string' || !path.isAbsolute(item)) throw new Error('Expected a local file.')
      const filename = await fs.realpath(item)
      const stats = await fs.stat(filename, { bigint: true })
      if (!stats.isFile()) throw new Error('Expected a regular file.')
      const leaseId = randomUUID(), nonce = randomUUID()
      pending.push({ filename, nonce, lifetime: new AbortController(), version: version(stats), value: {
        leaseId, name: path.basename(filename), size: Number(stats.size), mtimeMs: Number(stats.mtimeNs) / 1e6,
        mimeType: inferPreviewMimeTypeFromPath(filename), streamUrl: `hbs-extension://${this.token}/__file-lease/${leaseId}?lease=${nonce}`,
      } })
    }
    current()
    this.signal.throwIfAborted()
    for (const lease of pending) this.leases.set(lease.value.leaseId, lease)
    return pending.map(lease => lease.value)
  }

  async open(id: unknown, nonce?: string | null) {
    const lease = typeof id === 'string' && this.leases.get(id)
    if (!lease || nonce !== undefined && nonce !== lease.nonce) throw new Error('Invalid file lease.')
    const handle = await fs.open(lease.filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const check = async () => {
        if (version(await handle.stat({ bigint: true })) !== lease.version || await fs.realpath(lease.filename) !== lease.filename
          || version(await fs.lstat(lease.filename, { bigint: true })) !== lease.version) throw new Error('Leased file changed.')
        lease.lifetime.signal.throwIfAborted()
        this.signal.throwIfAborted()
      }
      await check()
      return { handle, absolutePath: lease.filename, size: BigInt(lease.value.size), mime: lease.value.mimeType, signal: lease.lifetime.signal, check }
    } catch (error) { await handle.close(); throw error }
  }

  async copyTo(id: unknown, filename: string, current: () => void) {
    const file = await this.open(id)
    let created = false
    const nativeCopy = async (source: string) => {
      current()
      await fs.copyFile(source, filename, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      created = true
    }
    try {
      const procFd = '/proc/self/fd/' + file.handle.fd
      if (process.platform === 'linux' && await fs.realpath(procFd).catch(() => null) === file.absolutePath) {
        await nativeCopy(procFd)
      } else {
        // Pin the source inode under a private Host name before using native copyFile.
        // Never put a writable link to the read-only original in the destination project.
        const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-file-lease-'))
        const pin = path.join(staging, 'source')
        try {
          const writable = (await file.handle.stat()).mode & 0o200
          const linked = writable && await fs.link(file.absolutePath, pin).then(() => true, (error: NodeJS.ErrnoException) => {
            if (['EXDEV', 'ENOTSUP', 'EPERM', 'EACCES', 'EMLINK', 'EINVAL'].includes(error.code ?? '')) return false
            throw error
          })
          if (linked) {
            const identity = await file.handle.stat({ bigint: true }), alias = await fs.lstat(pin, { bigint: true })
            if (!alias.isFile() || version(identity) !== version(alias)) throw new Error('Leased file changed.')
            await file.check()
            current()
            await nativeCopy(pin)
          } else {
            current()
            const destination = await fs.open(filename, 'wx', 0o600)
            created = true
            try {
              const buffer = Buffer.allocUnsafe(1024 * 1024)
              let offset = 0
              while (offset < Number(file.size)) {
                file.signal.throwIfAborted()
                const { bytesRead } = await file.handle.read(buffer, 0, Math.min(buffer.length, Number(file.size) - offset), offset)
                if (!bytesRead) throw new Error('Leased file changed.')
                await destination.writeFile(buffer.subarray(0, bytesRead))
                offset += bytesRead
              }
            } finally { await destination.close() }
          }
        } finally { await fs.rm(pin, { force: true }); await fs.rmdir(staging) }
      }
      await file.check()
      current()
      const stats = await fs.lstat(filename, { bigint: true })
      if (!stats.isFile() || stats.size !== file.size) throw new Error('Import target changed.')
      return async () => {
        if (version(await fs.lstat(filename, { bigint: true })) !== version(stats)) throw new Error('Import target changed.')
        file.signal.throwIfAborted()
        current()
      }
    } catch (error) {
      if (created && await fs.realpath(path.dirname(filename)).catch(() => '') === path.dirname(filename)) await fs.rm(filename, {force:true})
      throw error
    } finally { await file.handle.close() }
  }

  async metadata() {
    const rows = []
    for (const { value } of this.leases.values()) {
      const file = await this.open(value.leaseId).catch(() => null)
      if (!file) continue
      try {
        const { leaseId, name, size, mtimeMs, mimeType } = value
        rows.push({ leaseId, path: file.absolutePath, name, size, mtimeMs, mimeType, access: 'read' as const })
      } finally { await file.handle.close() }
    }
    return rows
  }

  private async discard(writer: Writer) {
    await writer.handle.close().catch(() => {})
    const file = await fs.lstat(writer.temporary, {bigint:true}).catch(() => null)
    if (file && objectId(file) === writer.temporaryId && await fs.realpath(path.dirname(writer.temporary)).catch(() => '') === path.dirname(writer.temporary)) {
      await fs.rm(writer.temporary, { force: true })
    }
  }

  async request(raw: Record<string, unknown>, access: 'read' | 'read-write', current: () => void,
    slot: (target: unknown) => Promise<SaveDestination>) {
    if (raw.type === 'file-leases:list') return [...this.leases.values()].map(lease => lease.value)
    if (raw.type === 'file-leases:revoke') {
      if (typeof raw.leaseId !== 'string') throw new Error('Invalid file lease.')
      this.leases.get(raw.leaseId)?.lifetime.abort()
      this.leases.delete(raw.leaseId)
      return null
    }
    if (raw.type === 'file-leases:pick') {
      if (raw.multiSelections !== undefined && typeof raw.multiSelections !== 'boolean') throw new Error('Invalid selection mode.')
      const result = await dialog.showOpenDialog({ properties: raw.multiSelections ? ['openFile', 'multiSelections'] : ['openFile'], filters: filters(raw.filters) })
      current()
      return this.grant(result.canceled ? [] : result.filePaths, current)
    }
    if (access !== 'read-write') throw new Error('File write access required.')
    if (raw.type === 'file-leases:save-stream-begin') {
      let destination: SaveDestination
      if (raw.target !== undefined) destination = await slot(raw.target)
      else {
        const result = await dialog.showSaveDialog({ defaultPath: typeof raw.name === 'string' ? path.basename(raw.name) : undefined })
        if (result.canceled || !result.filePath) return null
        const parent = await fs.realpath(path.dirname(result.filePath))
        destination = { filename: path.join(parent, path.basename(result.filePath)), check: async () => {
          if (await fs.realpath(parent) !== parent) throw new Error('Save directory changed.')
        } }
      }
      await destination.check()
      current()
      const streamId = randomUUID(), temporary = path.join(path.dirname(destination.filename), '.hbs-stream-' + randomUUID())
      const handle = await fs.open(temporary, 'wx', 0o600)
      const writer: Writer = { temporary, temporaryId: objectId(await handle.stat({ bigint:true })), handle, destination, tail: Promise.resolve(), offset: 0 }
      try { current(); this.writers.set(streamId, writer); return { streamId } }
      catch (error) { await this.discard(writer); throw error }
    }
    const id = raw.streamId
    if (typeof id !== 'string') throw new Error('Invalid save stream.')
    const writer = this.writers.get(id)
    if (!writer) throw new Error('Save stream expired.')
    const operation = writer.tail.then(async () => {
      current()
      if (raw.type === 'file-leases:save-stream-chunk') {
        const bytes = raw.bytes instanceof Uint8Array ? raw.bytes : raw.bytes instanceof ArrayBuffer ? new Uint8Array(raw.bytes) : undefined
        if (!bytes || raw.offset !== writer.offset) throw new Error('Invalid stream offset or chunk.')
        await writer.handle.writeFile(bytes)
        writer.offset += bytes.byteLength
        return { offset: writer.offset }
      }
      if (raw.type === 'file-leases:save-stream-finish') {
        const pinned = version(await writer.handle.stat({ bigint: true }))
        await writer.handle.close()
        await writer.destination.check()
        if (version(await fs.lstat(writer.temporary, { bigint: true })) !== pinned) throw new Error('Save stream changed.')
        current()
        await fs.rename(writer.temporary, writer.destination.filename)
      } else if (raw.type === 'file-leases:save-stream-abort') await this.discard(writer)
      else throw new Error('Invalid save operation.')
      return null
    })
    if (raw.type !== 'file-leases:save-stream-chunk') this.writers.delete(id)
    writer.tail = operation
    try { return await operation } catch (error) {
      this.writers.delete(id)
      await this.discard(writer)
      throw error
    }
  }
}

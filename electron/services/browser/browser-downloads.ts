// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DownloadItem } from 'electron'
import type { BrowserWorkbenchDownloadEntry } from '@shared/browser/browserWorkbench'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'

interface OwnedDownload {
  entry: BrowserWorkbenchDownloadEntry
  item?: DownloadItem
  persisted?: boolean
}

/** Owns native downloads and their retained artifacts, independently of the selected tab. */
export class BrowserDownloads {
  private readonly records = new Map<string, OwnedDownload>()
  readonly loadIssue?: string
  constructor(private readonly directory: string, private readonly changed: () => void = () => {}) {
    let names: string[]
    try { names = fs.readdirSync(directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.loadIssue = `下载记录无法读取：${String(error)}`
      return
    }
    for (const name of names) {
      if (!/^[\da-f-]{36}$/i.test(name)) continue
      let folder: fs.Stats
      try { folder = fs.lstatSync(path.join(directory, name)) } catch (error) {
        this.loadIssue = `部分下载记录无法读取：${String(error)}`
        continue
      }
      if (!folder.isDirectory() || folder.isSymbolicLink()) continue
      const document = readConfigDocument(path.join(directory, name, 'download.json'))
      if (document.status !== 'valid' || document.parsed.schemaVersion !== 1 && document.parsed.schemaVersion !== 2) continue
      const value = document.parsed.entry
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = value as BrowserWorkbenchDownloadEntry
      if (entry.id !== name || typeof entry.originalFileName !== 'string' || typeof entry.safeFileName !== 'string'
          || entry.safeFileName === '.' || entry.safeFileName === '..' || /[<>:"/\\|?*\u0000-\u001f]/.test(entry.safeFileName)
          || path.basename(entry.safeFileName) !== entry.safeFileName || !Number.isFinite(entry.createdAtMs)
          || !['in_progress', 'completed', 'cancelled', 'interrupted'].includes(entry.state)) continue
      if (typeof entry.fileType !== 'string' || entry.mimeType !== null && typeof entry.mimeType !== 'string'
        || entry.sourceUrl !== null && typeof entry.sourceUrl !== 'string' || entry.sourceDomain !== null && typeof entry.sourceDomain !== 'string'
        || entry.sessionId !== undefined && entry.sessionId !== null && typeof entry.sessionId !== 'string'
        || entry.tabId !== undefined && typeof entry.tabId !== 'string'
        || ['receivedBytes', 'totalBytes', 'completedAtMs'].some(key => { const value: unknown = entry[key as 'receivedBytes' | 'totalBytes' | 'completedAtMs']; return value !== undefined && value !== null && !Number.isFinite(value) })
        || entry.error !== undefined && typeof entry.error !== 'string') continue
      const state = entry.state === 'in_progress' ? 'interrupted' : entry.state
      const destination = document.parsed.schemaVersion === 1 ? path.join(directory, name, entry.safeFileName) : entry.path
      if (destination !== undefined && (typeof destination !== 'string' || !path.isAbsolute(destination))) continue
      this.records.set(name, { persisted: true, entry: { ...entry, state, path: destination, canResume: false, paused: false } })
    }
  }

  private ownDirectory(id: string): string {
    const directory = path.join(this.directory, id)
    fs.mkdirSync(directory, { recursive: true })
    const canonicalRoot = fs.realpathSync.native(this.directory)
    const canonicalDirectory = fs.realpathSync.native(directory)
    if (path.dirname(canonicalDirectory) !== canonicalRoot || fs.lstatSync(directory).isSymbolicLink()) throw new Error('browser_download_directory_changed')
    return canonicalDirectory
  }

  private save(record: OwnedDownload) {
    try {
      const filename = path.join(this.ownDirectory(record.entry.id), 'download.json')
      const { error: _metadataError, ...entry } = record.entry
      writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: JSON.stringify({ schemaVersion: 2, entry }) })
      record.persisted = true
      delete record.entry.error
    } catch (error) {
      record.entry.error = `下载记录未保存：${String(error)}`
    }
  }

  add(item: DownloadItem, owner: { tabId: string; sessionId: string | null }, options?: { directory: string; ask: boolean; filename?: string }): BrowserWorkbenchDownloadEntry {
    const id = randomUUID()
    const originalFileName = options?.filename ?? item.getFilename()
    let safeFileName = path.basename(originalFileName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '') || 'download'
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeFileName) || ['download.json', 'download.json.bak'].includes(safeFileName.toLowerCase())) safeFileName = `file-${safeFileName}`
    let destination: string | undefined
    if (options?.ask) {
      item.setSaveDialogOptions({ defaultPath: path.join(options.directory, safeFileName), properties: ['showOverwriteConfirmation', 'createDirectory'] })
    } else {
      const targetDirectory = options?.directory ?? this.ownDirectory(id)
      fs.mkdirSync(targetDirectory, { recursive: true })
      destination = path.join(targetDirectory, safeFileName)
      const extension = path.extname(safeFileName), stem = path.basename(safeFileName, extension)
      const reserved = new Set([...this.records.values()].filter(record => record.item && record.entry.path).map(record => process.platform === 'win32' ? record.entry.path!.toLowerCase() : record.entry.path!))
      let suffix = 1
      while (fs.existsSync(destination) || reserved.has(process.platform === 'win32' ? destination.toLowerCase() : destination)) destination = path.join(targetDirectory, `${stem} (${suffix++})${extension}`)
      item.setSavePath(destination)
    }
    const sourceUrl = projectWebSourceUrl(item.getURL()) ?? null
    let sourceDomain: string | null = null
    if (sourceUrl) {
      try { sourceDomain = new URL(sourceUrl).hostname || null } catch { sourceDomain = null }
    }
    const record: OwnedDownload = { item, entry: {
      id, tabId: owner.tabId, sessionId: owner.sessionId, state: 'in_progress', createdAtMs: Date.now(),
      originalFileName, safeFileName: destination ? path.basename(destination) : safeFileName, path: destination, mimeType: item.getMimeType() || null, fileType: path.extname(safeFileName),
      sourceUrl, sourceDomain, receivedBytes: 0, totalBytes: item.getTotalBytes(),
    } }
    this.save(record)
    this.records.set(id, record)
    const update = () => {
      record.entry = { ...record.entry, receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes(), paused: item.isPaused(), canResume: item.canResume() }
      const savedPath = item.getSavePath?.()
      if (savedPath && savedPath !== record.entry.path) { record.entry.path = savedPath; record.entry.safeFileName = path.basename(savedPath); this.save(record) }
    }
    item.on('updated', (_event, state) => { update(); record.entry.state = state === 'interrupted' ? 'interrupted' : 'in_progress'; this.changed() })
    item.once('done', (_event, state) => {
      update()
      record.entry = { ...record.entry, state, completedAtMs: Date.now(), canResume: false, paused: false }
      record.item = undefined
      this.save(record)
      this.changed()
    })
    this.changed()
    return { ...record.entry }
  }

  list(tabId?: string, sessionId?: string): BrowserWorkbenchDownloadEntry[] {
    return [...this.records.values()].filter(({ entry }) => (tabId === undefined || entry.tabId === tabId) && (sessionId === undefined || entry.sessionId === sessionId)).map(({ entry }) => ({ ...entry })).sort((left, right) => right.createdAtMs - left.createdAtMs)
  }
  control(id: string, action: 'cancel' | 'pause' | 'resume'): BrowserWorkbenchDownloadEntry {
    const record = this.records.get(id)
    if (!record) throw new Error('browser_download_not_found')
    if (!record.item) throw new Error('browser_download_no_longer_active')
    if (action === 'cancel') record.item.cancel()
    else if (action === 'pause') record.item.pause()
    else {
      if (!record.item.canResume()) throw new Error('browser_download_cannot_resume')
      record.item.resume()
    }
    if (record.item) record.entry = { ...record.entry, paused: record.item.isPaused(), canResume: record.item.canResume() }
    this.changed()
    return { ...record.entry }
  }
  remove(ids: Set<string>): void {
    for (const id of ids) {
      const record = this.records.get(id)
      if (!record) continue
      if (record.item) throw new Error('请先取消下载，再移除记录。')
      // Metadata is owned here. Downloaded files, including legacy artifacts in
      // the same folder, remain untouched when the user clears history.
      if (record.persisted) {
        const filename = path.join(this.directory, id, 'download.json')
        fs.rmSync(`${filename}.bak`, { force: true }); fs.rmSync(filename, { force: true })
      }
      this.records.delete(id)
    }
    this.changed()
  }
  cancelActive(tabId?: string): void {
    for (const record of this.records.values()) if (record.item && (tabId === undefined || record.entry.tabId === tabId)) record.item.cancel()
  }
}

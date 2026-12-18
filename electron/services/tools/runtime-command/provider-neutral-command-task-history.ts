// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ProviderNeutralCommandTaskHistoricalResult } from '@shared/runtime/runtimeCommandTask'

interface HistoryEntry extends Record<string, unknown> {
  result?: ProviderNeutralCommandTaskHistoricalResult
  removed?: boolean
}
interface HistoryFile extends Record<string, unknown> {
  schemaVersion: 1
  entries: Record<string, HistoryEntry>
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/u.test(id)

/** This file is a UI index. Its contents cannot issue controls or settle a Job. */
export class ProviderNeutralCommandTaskHistory {
  private readonly file: string
  private pending: Promise<void> = Promise.resolve()
  private writeFailed = false

  constructor(private readonly directory: string) {
    this.file = path.join(directory, 'task-history-view.json')
  }

  get persistenceError() { return this.writeFailed ? 'task_history_write_failed' as const : undefined }

  read(): Readonly<Record<string, Readonly<HistoryEntry>>> {
    return Object.fromEntries(Object.entries(this.load().entries).map(([id, entry]) => {
      const saved = entry.result
      const result = saved ? { status: saved.status, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
        ...(saved.description === undefined ? {} : { description: saved.description }),
        ...(saved.exitCode === undefined ? {} : { exitCode: saved.exitCode }),
        ...(saved.reasonCode === undefined ? {} : { reasonCode: saved.reasonCode }),
        ...(saved.message === undefined ? {} : { message: saved.message }),
      } : undefined
      return [id, { ...(result ? { result } : {}), ...(entry.removed ? { removed: true } : {}) }]
    }))
  }

  private load(): HistoryFile {
    let text: string
    try { text = readFileSync(this.file, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, entries: Object.create(null) }
      throw error
    }
    const value: unknown = JSON.parse(text)
    if (!record(value) || value.schemaVersion !== 1 || !record(value.entries)) throw new Error('task_history_view_unsupported')
    for (const [id, entry] of Object.entries(value.entries)) {
      if (!validId(id) || !record(entry) || (entry.removed !== undefined && typeof entry.removed !== 'boolean')) throw new Error('task_history_view_invalid')
      if (entry.result === undefined) continue
      const result = entry.result
      if (!record(result) || !['completed', 'failed', 'cancelled', 'timed_out'].includes(String(result.status))
          || typeof result.createdAt !== 'string' || !Number.isFinite(Date.parse(result.createdAt))
          || typeof result.updatedAt !== 'string' || !Number.isFinite(Date.parse(result.updatedAt))
          || (result.exitCode !== undefined && result.exitCode !== null && !Number.isSafeInteger(result.exitCode))
          || ['description', 'reasonCode', 'message'].some((key) => result[key] !== undefined && typeof result[key] !== 'string')) {
        throw new Error('task_history_view_invalid')
      }
    }
    // Preserve unknown v1 fields on writes. A future version is never overwritten.
    return { ...value, entries: Object.assign(Object.create(null), value.entries) } as unknown as HistoryFile
  }

  private update(change: (value: HistoryFile) => void): Promise<void> {
    const operation = this.pending.then(async () => {
      const value = this.load()
      change(value)
      await mkdir(this.directory, { recursive: true })
      const temporary = `${this.file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' })
        await rename(temporary, this.file)
      } finally { await rm(temporary, { force: true }).catch(() => undefined) }
      this.writeFailed = false
    })
    this.pending = operation.catch(() => { this.writeFailed = true })
    return operation
  }

  observe(taskId: string, result: ProviderNeutralCommandTaskHistoricalResult): Promise<void> {
    if (!validId(taskId)) return Promise.reject(new Error('invalid_task_id'))
    return this.update((value) => {
      const previous = value.entries[taskId]
      const extensions: Record<string, unknown> = { ...previous?.result }
      for (const key of ['status', 'createdAt', 'updatedAt', 'description', 'exitCode', 'reasonCode', 'message']) delete extensions[key]
      value.entries[taskId] = { ...previous, result: { ...extensions, ...result } }
    })
  }

  remove(taskIds: readonly string[]): Promise<void> {
    if (taskIds.some((id) => !validId(id))) return Promise.reject(new Error('invalid_task_id'))
    return this.update((value) => {
      for (const id of taskIds) value.entries[id] = { ...value.entries[id], removed: true }
    })
  }

  show(taskId: string): Promise<void> {
    if (!validId(taskId)) return Promise.reject(new Error('invalid_task_id'))
    return this.update((value) => { if (value.entries[taskId]) value.entries[taskId] = { ...value.entries[taskId], removed: false } })
  }

  flush(): Promise<void> { return this.pending }
}

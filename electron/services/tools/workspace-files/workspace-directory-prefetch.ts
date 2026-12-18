// SPDX-License-Identifier: MPL-2.0
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import type { ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import type { GitignoreRuleStack } from './workspace-gitignore'
import type { WorkerPathIdentity, WorkerSkippedEntry } from './workspace-traversal-worker'

export interface DirectoryChild {
  target: ResolvedToolExecutionPath
  identity: WorkerPathIdentity
}

export interface DirectoryQuery {
  kind: 'glob' | 'search'
  root: string
  pattern?: string
  privateRoot?: string
  explicitIgnoredTarget: boolean
  gitignoreCeiling: string
  explicitGitignoreTargets: readonly string[]
  deadlineAt: number
}

export interface DirectoryInspection extends DirectoryChild {
  query: DirectoryQuery
  inherited: GitignoreRuleStack['layers']
  nested: boolean
  batch?: readonly DirectoryName[]
}

export interface DirectoryName {
  name: string
  kind: 'directory' | 'file' | 'link' | 'other'
}

export interface DirectoryEntryObservation {
  name: string
  child?: DirectoryChild
  descend?: boolean
  skipped?: WorkerSkippedEntry
  error?: TraversalError
}

export interface DirectoryPage {
  entries: DirectoryEntryObservation[]
  remaining?: readonly DirectoryName[]
  rules: GitignoreRuleStack['layers']
  skipped: WorkerSkippedEntry[]
}

export interface TraversalError { name: string; message: string; code?: string; path?: string }

export function restoreTraversalError(value: TraversalError): Error {
  const err = value.name === 'TypeError' ? new TypeError(value.message) : new Error(value.message)
  return Object.assign(err, value)
}

export type InspectionReply = { page: DirectoryPage } | { error: TraversalError } | null

// Scheduling granularity only. Smaller directories still return every entry.
export const METADATA_BATCH_ENTRIES = 32
const configuredIoThreads = Number(process.env.UV_THREADPOOL_SIZE)
const ioThreads = Number.isSafeInteger(configuredIoThreads) && configuredIoThreads > 0 ? configuredIoThreads : 4

// Only the owner commits observations. Speculation may finish out of order or
// be abandoned after a grep limit; helpers only read authorized metadata.
export class DirectoryPrefetch {
  private readonly pending = new Map<string, { port: MessagePort; reply: Promise<InspectionReply>; isReady: () => boolean }>()
  private window = 1
  private observedEntries = 0

  constructor(
    private readonly parallelism: number,
    private readonly activeSearches: Int32Array,
    private readonly dispatch: (inspection: DirectoryInspection, reply: MessagePort) => void,
  ) {}

  private get searchCount() {
    return Math.max(1, Atomics.load(this.activeSearches, 0))
  }

  private get capacity() {
    return Math.max(0, Math.floor(this.parallelism / this.searchCount) - 1)
  }

  get readAhead(): number {
    // Async reads share the process's libuv I/O pool across all search workers.
    return Math.max(1, Math.min(this.window + 1, this.capacity + 1, Math.floor(ioThreads / this.searchCount)))
  }

  private offer(key: string, inspection: DirectoryInspection): boolean {
    if (this.pending.size >= Math.min(this.window, this.capacity)) return false
    const { port1, port2 } = new MessageChannel()
    let ready = false
    const reply = new Promise<InspectionReply>(resolve => {
      port1.once('message', (value: InspectionReply) => { ready = true; resolve(value) })
      port1.once('close', () => resolve({ error: { name: 'Error', message: 'workspace_directory_reader_closed' } }))
    })
    this.pending.set(key, { port: port1, reply, isReady: () => ready })
    this.dispatch(inspection, port2)
    return true
  }

  siblings(children: readonly DirectoryChild[], context: Pick<DirectoryInspection, 'query' | 'inherited'>) {
    let next = 1
    return (current: number) => {
      if (this.observedEntries < METADATA_BATCH_ENTRIES) return
      next = Math.max(next, current + 1)
      while (next < children.length) {
        const child = children[next]!
        if (!this.offer(child.target.absolutePath, { ...context, ...child, nested: true })) break
        next++
      }
    }
  }

  async *batches(
    inspection: DirectoryInspection, names: readonly DirectoryName[],
    observe: (names: readonly DirectoryName[]) => Iterable<DirectoryEntryObservation>,
  ): AsyncIterable<Iterable<DirectoryEntryObservation>> {
    // Amortize messaging over many path checks in a single wide directory.
    this.observedEntries += names.length
    const batchSize = Math.max(METADATA_BATCH_ENTRIES, Math.ceil(names.length / (this.capacity + 1)))
    let next = batchSize
    for (let start = 0; start < names.length; start += batchSize) {
      if (Date.now() >= inspection.query.deadlineAt) return
      next = Math.max(next, start + batchSize)
      while (next < names.length) {
        const key = inspection.target.absolutePath + '\0' + next
        if (!this.offer(key, { ...inspection, batch: names.slice(next, next + batchSize) })) break
        next += batchSize
      }
      const key = inspection.target.absolutePath + '\0' + start
      const ready = this.pending.has(key) ? await this.take(key, inspection.query.deadlineAt) : undefined
      if (ready) yield ready.entries
      else {
        const local = observe(names.slice(start, start + batchSize))
        // Commit a timed prefix entry by entry while the caller still has time.
        yield Number.isFinite(inspection.query.deadlineAt) ? local : Array.from(local)
      }
    }
  }

  async take(key: string, deadlineAt: number): Promise<DirectoryPage | undefined> {
    const entry = this.pending.get(key)
    if (!entry) return undefined
    this.pending.delete(key)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const waitedForReader = !entry.isReady()
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) return undefined
      const reply = remaining <= 2 ** 31 - 1
        ? await Promise.race([entry.reply, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining) })])
        : await entry.reply
      if (!reply) {
        this.window = Math.max(1, this.window - 1)
        return undefined
      }
      if ('error' in reply) throw restoreTraversalError(reply.error)
      if (waitedForReader) this.window = Math.max(1, Math.min(this.capacity, this.window + 1))
      return reply.page
    } finally {
      clearTimeout(timer)
      entry.port.close()
    }
  }

  close(): void {
    for (const entry of this.pending.values()) entry.port.close()
    this.pending.clear()
  }
}

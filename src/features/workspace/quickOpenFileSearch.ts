// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceDirectoryPage, WorkspaceFileNode } from '@shared/workspace/workspaceFiles'
import { translateActiveUiText } from '@/i18n/I18nProvider'

/** One open palette owns this append-only list and the matches for its current query. */
export class QuickOpenFileIndex {
  private readonly nodes: WorkspaceFileNode[] = []
  private readonly keys: string[] = []
  private needle = ''
  private processed = 0
  private readonly matches: number[] = []

  append(files: readonly WorkspaceFileNode[]) {
    for (const file of files) this.nodes.push(file)
    return this.nodes.length
  }

  window(query: string, count: number, limit: number, countAll: boolean) {
    const needle = query.replaceAll('\\', '/')
    if (!needle) return { files: this.nodes.slice(0, Math.min(count, limit)), total: count }
    if (needle !== this.needle || this.processed > count) {
      this.needle = needle
      this.processed = 0
      this.matches.length = 0
    }
    while (this.processed < count && (countAll || this.matches.length < limit)) {
      const i = this.processed++
      const node = this.nodes[i]!
      const key = this.keys[i] ??= `${node.name} ${node.path} `.toLocaleLowerCase()
      if (key.includes(needle)) this.matches.push(i)
    }
    return {
      files: this.matches.slice(0, limit).map(i => this.nodes[i]!),
      total: this.processed === count ? this.matches.length : undefined,
    }
  }
}

/** Each await is a cancellation point; pagination continues through filtered empty pages. */
export async function scanQuickOpenFiles(input: {
  readPage: (path: string, cursor: string | null) => Promise<WorkspaceDirectoryPage>
  closePage?: (cursor: string) => Promise<void>
  signal: AbortSignal
  onFiles: (files: WorkspaceFileNode[]) => void
  onNodes?: (nodes: WorkspaceFileNode[]) => void
}): Promise<string[]> {
  const directories = ['']
  const seen = new Set(directories)
  const unreadable = new Set<string>()
  for (const directory of directories) {
    let cursor: string | null = null
    const seenCursors = new Set<string>()
    const closePending = () => {
      // The Host owns this handle and can close it while the next page is pending.
      // The finally block also releases a first cursor issued after cancellation.
      if (cursor) void input.closePage?.(cursor).catch(() => {})
    }
    input.signal.addEventListener('abort', closePending, { once: true })
    try {
      do {
        if (input.signal.aborted) return []
        let page: WorkspaceDirectoryPage
        try {
          page = await input.readPage(directory, cursor)
          cursor = page.nextCursor
          if (page.nextCursor && seenCursors.has(page.nextCursor)) throw new Error(translateActiveUiText('文件目录分页未能继续，请重试。'))
        } catch (error) {
          if (input.signal.aborted) return []
          if (!directory) throw error
          unreadable.add(directory)
          break
        }
        if (input.signal.aborted) return []
        for (const unreadablePath of page.unreadablePaths ?? []) unreadable.add(unreadablePath)
        for (const node of page.nodes) {
          if (node.isFolder && !seen.has(node.path)) { directories.push(node.path); seen.add(node.path) }
        }
        input.onNodes?.(page.nodes)
        input.onFiles(page.nodes.filter((node) => !node.isFolder))
        if (cursor) seenCursors.add(cursor)
      } while (cursor !== null)
    } finally {
      input.signal.removeEventListener('abort', closePending)
      if (cursor) await input.closePage?.(cursor)
    }
  }
  return [...unreadable]
}

// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileNode } from '@shared/workspace/workspaceFiles'

const VISIBLE_MENTIONS = 24

interface Entry {
  node: WorkspaceFileNode
  pathKey: string
  nameKey: string
}
interface Ranked { entry: Entry; score: number }

function compare(left: Ranked, right: Ranked) {
  const a = left.entry.node.path, b = right.entry.node.path
  return left.score - right.score || a.length - b.length || a.localeCompare(b)
}

/** One scan owns these entries. A published count pins the prefix visible to a render. */
export class WorkspaceMentionIndex {
  private readonly entries: Entry[] = []
  private query?: string
  private processed = 0
  private readonly best: Ranked[] = []

  append(nodes: readonly WorkspaceFileNode[]): number {
    for (const node of nodes) {
      const path = node.path.replace(/\\/gu, '/')
      this.entries.push({
        node: path === node.path ? node : { ...node, path },
        pathKey: path.normalize('NFKC').toLowerCase(), nameKey: node.name.normalize('NFKC').toLowerCase(),
      })
    }
    return this.entries.length
  }

  matches(query: string, count: number): WorkspaceFileNode[] {
    const needle = query.normalize('NFKC').toLowerCase()
    if (this.query !== needle || count < this.processed) {
      this.query = needle
      this.processed = 0
      this.best.length = 0
    }
    for (; this.processed < count; this.processed++) {
      const entry = this.entries[this.processed]!
      if (needle && !entry.pathKey.includes(needle) && !entry.nameKey.includes(needle)) continue
      const score = !needle
        ? (entry.node.path.includes('/') ? 2 : 0) + (entry.node.isFolder ? 0 : 1)
        : entry.nameKey === needle ? 0 : entry.nameKey.startsWith(needle) ? 1 : entry.pathKey.startsWith(needle) ? 2 : 3
      const candidate = { entry, score }
      const best = this.best
      if (best.length === VISIBLE_MENTIONS && compare(candidate, best[best.length - 1]!) >= 0) continue
      // Place ties after earlier entries, matching a stable sort in discovery order.
      let low = 0, high = best.length
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2)
        if (compare(candidate, best[mid]!) < 0) high = mid
        else low = mid + 1
      }
      best.splice(low, 0, candidate)
      if (best.length > VISIBLE_MENTIONS) best.pop()
    }
    return this.best.map(item => item.entry.node)
  }
}

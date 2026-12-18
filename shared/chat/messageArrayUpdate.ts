// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from './workbenchMessageProtocol'

type Rows = readonly ChatMessage[]

// Keys and predecessor links must not keep evicted transcripts or every streaming frame alive.
const tailPrefixes = new WeakMap<Rows, object>()
const appendParents = new WeakMap<Rows, WeakRef<Rows>>()

function inheritTailPrefix(previous: Rows, next: Rows) {
  const prefix = tailPrefixes.get(previous) ?? {}
  tailPrefixes.set(previous, prefix)
  tailPrefixes.set(next, prefix)
}

export function unchangedMessagePrefix(previous: Rows, next: Rows): number {
  if (previous === next || appendParents.get(next)?.deref() === previous) return previous.length
  const prefix = tailPrefixes.get(next)
  return prefix && prefix === tailPrefixes.get(previous) ? Math.max(0, next.length - 1) : 0
}

/** One private mutable copy per batch. Only writes to the final slot inherit a prefix. */
export function beginMessageArrayUpdate(source: Rows) {
  const rows = source.slice()
  let firstChange = rows.length
  return {
    at(index: number) { return rows[index] },
    findId(id: string) { return rows.findIndex(row => row.id === id) },
    replace(index: number, row: ChatMessage) {
      rows[index] = row
      firstChange = Math.min(firstChange, index)
    },
    finish() {
      if (firstChange === source.length - 1) inheritTailPrefix(source, rows)
      return rows
    },
  }
}

export function appendChatMessages(source: Rows, additions: Rows): ChatMessage[] {
  const rows = [...source, ...additions]
  appendParents.set(rows, new WeakRef(source))
  return rows
}

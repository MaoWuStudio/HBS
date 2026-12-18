// SPDX-License-Identifier: MPL-2.0
import { documentTextChange, type HbsDocumentAnchor } from '@hongbaoshu/frontend-api/experimental'
import { docToBlocks, type BlockNoteEditor } from '@blocknote/core'

/** Serialize markers in a detached transaction, without mutating the editor or searching repeated text. */
export async function blockSelection(editor: BlockNoteEditor, source: string, prefix = ''): Promise<HbsDocumentAnchor | null> {
  const state = editor.prosemirrorState, { from, to, empty } = state.selection
  if (empty) return null
  const token = crypto.randomUUID().replace(/-/gu, ''), start = `HBSSTART${token}`, end = `HBSEND${token}`
  const startMarks = state.doc.resolve(from).nodeAfter?.marks ?? state.doc.resolve(from).marks()
  const endMarks = state.doc.resolve(to).nodeBefore?.marks ?? state.doc.resolve(to).marks()
  const detached = state.tr.insert(to, state.schema.text(end, endMarks)).insert(from, state.schema.text(start, startMarks))
  const blocks: typeof editor.document = docToBlocks(detached.doc)
  const marked = prefix + await editor.blocksToMarkdownLossy(blocks)
  const begin = marked.indexOf(start), finish = marked.indexOf(end)
  if (begin < 0 || finish < begin) return null
  const plain = marked.replace(start, '').replace(end, '')
  // Lossy or stale projections retain the existing source-editing path, never an approximate range.
  if (plain.trimEnd() !== source.trimEnd()) return null
  const anchor = { from: begin, to: finish - start.length, quote: plain.slice(begin, finish - start.length) }
  return source.slice(anchor.from, anchor.to) === anchor.quote ? anchor : null
}

/** Invert the same marker serialization for source navigation without guessing repeated text. */
export async function blockSourceSelection(editor: BlockNoteEditor, source: string, anchor: HbsDocumentAnchor, prefix = ''): Promise<{ from: number; to: number } | null> {
  if (source.slice(anchor.from, anchor.to) !== anchor.quote) return null
  const state = editor.prosemirrorState, ranges: Array<{ position: number; index: number; length: number }> = []
  let count = 0
  state.doc.descendants((node, position) => {
    if (node.isText) { const length = node.nodeSize + 1; ranges.push({ position, index: count, length }); count += length }
  })
  const locate = async (offset: number, end: boolean): Promise<number | null> => {
    const marker = `HBSLOCATION${crypto.randomUUID().replace(/-/gu, '')}`
    let low = 0, high = count - 1
    while (low <= high) {
      const middle = Math.floor((low + high) / 2), range = ranges.find(item => middle >= item.index && middle < item.index + item.length)!
      const position = range.position + middle - range.index, resolved = state.doc.resolve(position)
      const marks = (end ? resolved.nodeBefore : resolved.nodeAfter)?.marks ?? resolved.marks()
      const markedDoc = state.tr.insert(position, state.schema.text(marker, marks)).doc
      const blocks: typeof editor.document = docToBlocks(markedDoc)
      const marked = prefix + await editor.blocksToMarkdownLossy(blocks)
      const found = marked.indexOf(marker)
      if (found < 0 || marked.replace(marker, '').trimEnd() !== source.trimEnd()) return null
      if (found === offset) return position
      if (found < offset) low = middle + 1
      else high = middle - 1
    }
    return null
  }
  const from = await locate(anchor.from, false), to = await locate(anchor.to, true)
  return from !== null && to !== null && from <= to && state === editor.prosemirrorState ? { from, to } : null
}

/** Textarea normalizes CRLF/CR; public source offsets always address original bytes' decoded text. */
function sourceOffset(source: string, offset: number): number {
  let raw = 0, shown = 0
  while (raw < source.length && shown < offset) {
    if (source[raw] === '\r' && source[raw + 1] === '\n') raw++
    raw++; shown++
  }
  return raw
}
export function sourceSelection(source: string, from: number, to: number): HbsDocumentAnchor | null {
  if (from === to) return null
  const start = sourceOffset(source, from), end = sourceOffset(source, to)
  return { from: start, to: end, quote: source.slice(start, end) }
}
export function applyTextareaInput(source: string, displayed: string): string {
  const edits = documentTextChange(source.replace(/\r\n?/gu, '\n'), displayed)
  const ending = source.includes('\r\n') ? '\r\n' : source.includes('\r') ? '\r' : '\n'
  for (const edit of edits.reverse()) {
    const from = sourceOffset(source, edit.from), to = sourceOffset(source, edit.to)
    source = source.slice(0, from) + edit.insert.replace(/\r\n?|\n/gu, ending) + source.slice(to)
  }
  return source
}

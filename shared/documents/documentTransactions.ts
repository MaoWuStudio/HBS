// SPDX-License-Identifier: MPL-2.0
import type { HbsDocumentEdit } from '@hongbaoshu/frontend-api/experimental'

/** Apply source edits against one observed revision; return a local inverse. */
export function applyDocumentEdits(markdown: string, edits: readonly HbsDocumentEdit[]): { markdown: string; inverse: HbsDocumentEdit[] } {
  const ordered = [...edits].sort((a, b) => a.from - b.from)
  let end = 0, delta = 0
  const inverse: HbsDocumentEdit[] = []
  for (const edit of ordered) {
    if (!Number.isSafeInteger(edit.from) || !Number.isSafeInteger(edit.to) || edit.from < end || edit.to < edit.from || edit.to > markdown.length
      || markdown.slice(edit.from, edit.to) !== edit.expectedText) throw new Error('document_edit_conflict')
    inverse.push({ from: edit.from + delta, to: edit.from + delta + edit.insert.length, expectedText: edit.insert, insert: edit.expectedText })
    delta += edit.insert.length - (edit.to - edit.from)
    end = edit.to
  }
  for (const edit of [...ordered].reverse()) markdown = markdown.slice(0, edit.from) + edit.insert + markdown.slice(edit.to)
  return { markdown, inverse }
}

// SPDX-License-Identifier: MPL-2.0
import type { FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import { fileSelectionLineRange } from './fileTextSelection'

export interface FileAnnotationMarker { id: string; line: number; number: number }

/** A moved unique excerpt may be re-anchored. Ambiguous or missing text stays in the thread list. */
export function locateFileAnnotationMarkers(content: string, annotations: readonly FileAnnotationSummary[]): FileAnnotationMarker[] {
  return annotations.flatMap((annotation, index) => {
    if (!annotation.quotePreview) return []
    const start = content.indexOf(annotation.quotePreview)
    if (start < 0) return []
    const range = fileSelectionLineRange(content, start, start + annotation.quotePreview.length)
    if (content.indexOf(annotation.quotePreview, start + 1) < 0) return [{ id: annotation.id, line: range.startLine, number: index + 1 }]
    if (annotation.selection) {
      const lines = content.split(/\r\n|\r|\n/u)
      const saved = lines.slice(annotation.selection.startLine - 1, annotation.selection.endLine).join('\n')
      if (saved.includes(annotation.quotePreview.replace(/\r\n|\r/gu, '\n'))) return [{ id: annotation.id, line: annotation.selection.startLine, number: index + 1 }]
    }
    return []
  })
}

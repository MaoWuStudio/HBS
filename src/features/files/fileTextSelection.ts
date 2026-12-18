// SPDX-License-Identifier: MPL-2.0
export interface FileTextSelection {
  resourceKey?: string
  sourceLabel?: string
  text: string
  startLine?: number
  endLine?: number
  rect: { left: number; right: number; top: number; bottom: number }
}

export function fileSelectionLineRange(content: string, startOffset: number, endOffset: number): { startLine: number; endLine: number } {
  const startLine = content.slice(0, startOffset).split(/\r\n|\r|\n/).length
  const endLine = content.slice(0, Math.max(startOffset, endOffset - 1)).split(/\r\n|\r|\n/).length
  return { startLine, endLine }
}

export function uniqueFileSelectionLineRange(content: string, text: string): { startLine: number; endLine: number } | undefined {
  const index = content.indexOf(text)
  if (!text || index < 0 || content.indexOf(text, index + 1) >= 0) return undefined
  return fileSelectionLineRange(content, index, index + text.length)
}

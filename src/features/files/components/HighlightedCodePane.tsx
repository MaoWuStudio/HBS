// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef } from 'react'
import hljs from 'highlight.js/lib/common'
import type { FileAnnotationMarker } from '@/features/files/fileAnnotationAnchors'

interface HighlightedCodePaneProps {
  content: string
  language?: string | null
  highlightRange?: {
    startLine?: number
    endLine?: number
  }
  loading?: boolean
  annotationMarkers?: readonly FileAnnotationMarker[]
  onOpenAnnotation?: (id: string) => void
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function countIndentColumns(line: string) {
  let columns = 0
  for (const char of line) {
    if (char === ' ') {
      columns += 1
      continue
    }
    if (char === '\t') {
      columns += 2
      continue
    }
    break
  }
  return columns
}

function countIndentGuideDepth(indentColumns: number) {
  return Math.floor(indentColumns / 2)
}

function highlightLine(line: string, language?: string | null) {
  if (!line) {
    return '&nbsp;'
  }

  if (!language) {
    return escapeHtml(line)
  }

  try {
    return hljs.highlight(line, { language, ignoreIllegals: true }).value || escapeHtml(line)
  } catch {
    return escapeHtml(line)
  }
}

export function HighlightedCodePane({
  content,
  language = null,
  highlightRange,
  loading = false,
  annotationMarkers = [],
  onOpenAnnotation,
}: HighlightedCodePaneProps) {
  const editorRef = useRef<HTMLDivElement | null>(null)
  const lines = useMemo(() => content.split(/\r?\n/), [content])
  const highlightedLines = useMemo(
    () => lines.map((line) => highlightLine(line, language)),
    [language, lines],
  )
  const normalizedHighlightRange = useMemo(() => {
    if (typeof highlightRange?.startLine !== 'number') {
      return null
    }
    const safeStart = Math.max(1, Math.min(lines.length, highlightRange.startLine))
    const requestedEnd = typeof highlightRange.endLine === 'number'
      ? highlightRange.endLine
      : highlightRange.startLine
    const safeEnd = Math.max(safeStart, Math.min(lines.length, requestedEnd))
    return {
      startLine: safeStart,
      endLine: safeEnd,
    }
  }, [highlightRange?.endLine, highlightRange?.startLine, lines.length])

  useEffect(() => {
    if (!normalizedHighlightRange || !editorRef.current) {
      return
    }

    const target = editorRef.current.querySelector<HTMLElement>(
      `[data-line-number="${normalizedHighlightRange.startLine}"]`,
    )
    target?.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: loading ? 'auto' : 'smooth',
    })
  }, [loading, normalizedHighlightRange])

  return (
    <div ref={editorRef} className="code-viewer__editor code-viewer__editor--rich">
      <div className="code-viewer__gutter">
        {lines.map((_, index) => (
          <div
            key={`gutter-${index}`}
            data-line-number={index + 1}
            className={`code-viewer__line-number ${
              normalizedHighlightRange && index + 1 >= normalizedHighlightRange.startLine && index + 1 <= normalizedHighlightRange.endLine
                ? 'code-viewer__line-number--highlighted'
                : ''
            }`}
          >
            {index + 1}
          </div>
        ))}
      </div>

      <div className="code-viewer__code code-viewer__code--rich">
        {highlightedLines.map((lineHtml, index) => {
          const lineNumber = index + 1
          const indentColumns = countIndentColumns(lines[index] ?? '')
          const indentGuideDepth = countIndentGuideDepth(indentColumns)
          return (
            <div
              key={`line-${lineNumber}`}
              data-line-number={lineNumber}
              className={`code-viewer__code-line code-viewer__code-line--rich ${
                normalizedHighlightRange && lineNumber >= normalizedHighlightRange.startLine && lineNumber <= normalizedHighlightRange.endLine
                  ? 'code-viewer__code-line--highlighted'
                  : ''
              }`}
              style={{ ['--code-indent-guide-depth' as string]: String(indentGuideDepth) }}
            >
              {indentGuideDepth > 0 ? (
                <span
                  aria-hidden="true"
                  className="code-viewer__indent-guides"
                />
              ) : null}
              <span
                className="code-viewer__code-line-html hljs"
                dangerouslySetInnerHTML={{ __html: lineHtml }}
              />
              {onOpenAnnotation && annotationMarkers.filter((marker) => marker.line === lineNumber).map((marker) => <button key={marker.id} type="button" className="file-annotation-number" aria-label={`打开批注 ${marker.number}`} onClick={() => onOpenAnnotation(marker.id)}>{marker.number}</button>)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

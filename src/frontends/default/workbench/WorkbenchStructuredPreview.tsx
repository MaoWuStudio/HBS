// SPDX-License-Identifier: MPL-2.0
import { useEffect, useImperativeHandle, useMemo, useState, type Ref } from 'react'
import { parseCsvRecords } from '@shared/workspace/parseCsvRecords'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import type { DocumentPreviewAction, DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { useWorkbenchFileActions } from './WorkbenchFileActions'
import './WorkbenchStructuredPreview.css'

export type WorkbenchStructuredPreviewKind = 'delimited' | 'notebook' | 'zip'

interface NotebookCellPreview {
  readonly kind: 'markdown' | 'code' | 'raw'
  readonly executionCount: number | null
  readonly source: string
  readonly outputs: readonly string[]
}

const INITIAL_TABLE_ROWS = 500

function parseTsvRecords(content: string): string[][] {
  return content
    .replace(/\r\n/gu, '\n')
    .replace(/\r/gu, '\n')
    .split('\n')
    .filter((line, index, all) => !(index === all.length - 1 && line === ''))
    .map((line) => line.split('\t'))
}

function readNotebookStringLines(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((line) => typeof line === 'string')) return value.join('')
  return ''
}

function parseNotebookOutputs(rawOutputs: unknown): string[] {
  if (!Array.isArray(rawOutputs)) return []
  const items: string[] = []
  for (const entry of rawOutputs) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const out = entry as { output_type?: unknown; text?: unknown; data?: unknown; ename?: unknown; evalue?: unknown }
    if (out.output_type === 'stream') {
      const text = readNotebookStringLines(out.text).trimEnd()
      if (text) items.push(text)
    } else if (
      (out.output_type === 'execute_result' || out.output_type === 'display_data')
      && out.data
      && typeof out.data === 'object'
      && !Array.isArray(out.data)
    ) {
      const plain = readNotebookStringLines((out.data as Record<string, unknown>)['text/plain']).trimEnd()
      if (plain) items.push(plain)
    } else if (out.output_type === 'error') {
      const errLine = [typeof out.ename === 'string' ? out.ename : '', typeof out.evalue === 'string' ? out.evalue : ''].filter(Boolean).join(': ')
      if (errLine) items.push(errLine)
    }
  }
  return items
}

function parseNotebookCells(rawText: string): NotebookCellPreview[] | null {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const doc = parsed as { nbformat?: unknown; cells?: unknown }
    if (typeof doc.nbformat !== 'number' || !Array.isArray(doc.cells)) return null
    return doc.cells.flatMap((cell): NotebookCellPreview[] => {
      if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return []
      const record = cell as { cell_type?: unknown; execution_count?: unknown; source?: unknown; outputs?: unknown }
      const kind = record.cell_type === 'markdown' || record.cell_type === 'code' || record.cell_type === 'raw' ? record.cell_type : null
      if (!kind) return []
      return [{
        kind,
        executionCount: typeof record.execution_count === 'number' ? record.execution_count : null,
        source: readNotebookStringLines(record.source),
        outputs: kind === 'code' ? parseNotebookOutputs(record.outputs) : [],
      }]
    })
  } catch {
    return null
  }
}

export function WorkbenchStructuredPreview({
  kind,
  file,
  workspacePath,
  sessionId,
  previewRef,
}: {
  kind: WorkbenchStructuredPreviewKind
  file: WorkspaceFileResource
  workspacePath: string
  sessionId?: string | null
  previewRef?: Ref<DocumentPreviewHandle>
}) {
  const uiText = usePrototypeText()
  const actions = useWorkbenchFileActions()
  const [rowLimit, setRowLimit] = useState(INITIAL_TABLE_ROWS)
  const fileKey = `${workspacePath}\n${file.path}\n${file.lastModifiedAt ?? ''}\n${file.byteLength}`

  useEffect(() => {
    setRowLimit(INITIAL_TABLE_ROWS)
  }, [fileKey])

  const isTsv = /\.tsv$/iu.test(file.path)
  const delimited = useMemo(() => {
    if (kind !== 'delimited') return null
    const rows = isTsv ? parseTsvRecords(file.content) : parseCsvRecords(file.content)
    const rawHeaders = rows[0] ?? []
    const bodyRows = rows.slice(1)
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), rawHeaders.length)
    const headers = Array.from({ length: columnCount }, (_, index) => (
      index < rawHeaders.length && rawHeaders[index] !== '' ? rawHeaders[index]! : `Column ${index + 1}`
    ))
    return { headers, bodyRows, columnCount }
  }, [file.content, isTsv, kind])

  const notebookCells = useMemo(
    () => (kind === 'notebook' ? parseNotebookCells(file.content) : null),
    [file.content, kind],
  )

  const summaryText = useMemo(() => {
    if (kind === 'zip' && file.zipArchive) {
      return `${uiText('压缩包 · 共 {{count}} 项', { count: file.zipArchive.totalEntries })} · ${formatBytes(file.byteLength)}`
    }
    if (kind === 'notebook' && notebookCells) {
      return `${uiText('Notebook · 共 {{count}} 个单元格', { count: notebookCells.length })} · ${formatBytes(file.byteLength)}`
    }
    if (kind === 'delimited' && delimited) {
      return `${isTsv ? 'TSV' : 'CSV'} · ${uiText('{{rows}} 行 × {{columns}} 列', { rows: delimited.bodyRows.length, columns: delimited.columnCount })} · ${formatBytes(file.byteLength)}`
    }
    return ''
  }, [delimited, file.byteLength, file.zipArchive, isTsv, kind, notebookCells, uiText])

  useImperativeHandle(
    previewRef,
    () => ({
      getActions(): DocumentPreviewAction[] {
        return summaryText ? [{ label: summaryText, click: () => {}, disabled: true }] : []
      },
    }),
    [summaryText],
  )

  if (kind === 'zip' && file.zipArchive) {
    const { entries, totalEntries, truncated } = file.zipArchive
    return (
      <div className="hbs-struct-preview" data-screen-label="Files 压缩包预览">
        <div className="hbs-struct-archive-list">
          <div className="hbs-struct-archive-caption">
            <span>
              {uiText('共 {{count}} 项', { count: totalEntries })} · {formatBytes(file.byteLength)}
            </span>
            <button
              type="button"
              className="hbs-struct-link"
              onClick={() => { void actions.external({ workspacePath, relativePath: file.path }) }}
            >
              {uiText('用系统默认程序打开')}
            </button>
          </div>
          {entries.length === 0 ? (
            <div className="hbs-struct-archive-empty">
              {uiText('压缩包为空')}
            </div>
          ) : (
            <div className="hbs-struct-archive-rows">
              {entries.map((entry, idx) => (
                <div key={`${entry.path}:${idx}`} className="hbs-struct-archive-row">
                  <span
                    className="hbs-struct-archive-path"
                    style={{ color: entry.directory ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                    title={entry.path}
                  >
                    {entry.path}
                  </span>
                  {!entry.directory && (
                    <span className="hbs-struct-archive-size">{formatBytes(entry.byteLength)}</span>
                  )}
                </div>
              ))}
            </div>
          )}
          {truncated && (
            <p role="status" className="hbs-struct-archive-note">
              {uiText('仅展示前 {{shown}} 项，完整内容可交由系统默认程序查看。', { shown: entries.length })}
            </p>
          )}
        </div>
      </div>
    )
  }

  if (kind === 'notebook') {
    if (!notebookCells) {
      return (
        <div className="hbs-struct-preview" data-screen-label="Files Notebook 预览">
          <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-secondary)' }} role="status">
            {uiText('未能解析 Notebook 结构，可点击顶栏按钮切到源码查看。')}
          </div>
        </div>
      )
    }
    return (
      <div className="hbs-struct-preview" data-screen-label="Files Notebook 预览">
        <div className="hbs-struct-notebook">
          {notebookCells.map((cell, index) => (
            <section key={index} className="hbs-struct-cell">
              <div className="hbs-struct-cell__header">
                <span>
                  {cell.kind === 'code'
                    ? `In [${cell.executionCount ?? ' '}]`
                    : cell.kind === 'markdown'
                      ? 'Markdown'
                      : 'Raw'}
                </span>
                <span>#{index + 1}</span>
              </div>
              <div className="hbs-struct-cell__body">
                {cell.kind === 'markdown' ? (
                  <PrototypeMarkdown
                    content={cell.source}
                    workspaceRoot={workspacePath || undefined}
                    relativePath={file.path}
                    sessionId={sessionId ?? undefined}
                  />
                ) : (
                  <pre className="hbs-struct-cell__code">{cell.source}</pre>
                )}
              </div>
              {cell.outputs.length > 0 && (
                <div className="hbs-struct-cell__outputs">
                  {cell.outputs.map((output, outIdx) => (
                    <pre key={outIdx} className="hbs-struct-cell__output">{output}</pre>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </div>
    )
  }

  const visibleRows = delimited ? delimited.bodyRows.slice(0, rowLimit) : []
  const hasMoreRows = Boolean(delimited && delimited.bodyRows.length > rowLimit)
  const fileName = file.path.split(/[\\/]/u).pop() || file.path

  return (
    <div className="hbs-struct-preview" data-screen-label="Files 表格预览">
      <div
        tabIndex={0}
        role="region"
        aria-label={fileName}
        className="hbs-struct-table-wrap"
      >
        <table className="hbs-struct-table">
          <thead>
            <tr>
              <th scope="col" className="hbs-struct-table__rownum">#</th>
              {(delimited?.headers ?? []).map((header, index) => (
                <th key={`header-${index}`} scope="col">{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => (
              <tr key={`row-${rowIndex}`}>
                <td className="hbs-struct-table__rownum">{rowIndex + 1}</td>
                {(delimited?.headers ?? []).map((_, cellIndex) => (
                  <td key={`cell-${rowIndex}-${cellIndex}`} title={row[cellIndex] ?? ''}>
                    {row[cellIndex] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hasMoreRows && (
        <div className="hbs-struct-more">
          <button
            type="button"
            className="hbs-struct-btn"
            onClick={() => setRowLimit((current) => current + 500)}
          >
            {uiText('显示更多行（已显示 {{shown}} / {{total}}）', {
              shown: visibleRows.length,
              total: delimited?.bodyRows.length ?? 0,
            })}
          </button>
        </div>
      )}
    </div>
  )
}

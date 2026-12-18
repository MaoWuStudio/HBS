// SPDX-License-Identifier: MPL-2.0
import { parseCsvRecords } from '@shared/workspace/parseCsvRecords'
import { useMemo, useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { MonacoCodePane } from './MonacoCodePane'
import { formatBytes } from './fileViewerFormatting'

type CsvViewerTab = 'preview' | 'source' | 'info'

interface CsvFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function CsvFileViewer({
  file,
  workspacePath = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: CsvFileViewerProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<CsvViewerTab>('preview')
  const rows = useMemo(() => parseCsvRecords(file.content), [file.content])
  const rawHeaders = rows[0] ?? []
  const bodyRows = rows.slice(1)
  const columnCount = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.length), rawHeaders.length),
    [rawHeaders.length, rows],
  )
  const headers = useMemo(
    () => Array.from({ length: columnCount }, (_, index) => (
      index < rawHeaders.length ? rawHeaders[index] : `Column ${index + 1}`
    )),
    [columnCount, rawHeaders],
  )

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'preview', label: 'Preview' },
        { key: 'source', label: 'Source' },
        { key: 'info', label: 'Info' },
      ]}
      activeTab={tab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: 'CSV' },
      ]}
      actions={onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {tab === 'info' ? (
        <FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} />
      ) : tab === 'source' ? (
        <MonacoCodePane filePath={file.path} content={file.content} language="plaintext" loading={loading} />
      ) : (
        <div className="code-viewer__preview-shell">
          <div className="code-viewer__table-preview">
            <table>
              <thead>
                <tr>
                  {headers.map((header, index) => (
                    <th key={`header-${index}`} scope="col">{header}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, rowIndex) => (
                  <tr key={`row-${rowIndex}`}>
                    {headers.map((_, cellIndex) => (
                      <td key={`cell-${rowIndex}-${cellIndex}`}>{row[cellIndex] ?? ''}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </FileViewerFrame>
  )
}

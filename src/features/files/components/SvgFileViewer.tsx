// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { MonacoCodePane } from './MonacoCodePane'
import { formatBytes, resolveInlinePreviewSource } from './fileViewerFormatting'

type SvgViewerTab = 'preview' | 'source' | 'info'

interface SvgFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function SvgFileViewer({
  file,
  workspacePath = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: SvgFileViewerProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<SvgViewerTab>('preview')
  const previewSource = useMemo(() => resolveInlinePreviewSource(file), [file])
  const sourceAvailable = file.readMode !== 'metadata'
  const activeTab = tab === 'source' && !sourceAvailable ? 'preview' : tab

  useEffect(() => {
    if (!sourceAvailable && tab === 'source') {
      setTab('preview')
    }
  }, [sourceAvailable, tab])

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'preview', label: 'Preview' },
        ...(sourceAvailable ? [{ key: 'source' as const, label: 'Source' }] : []),
        { key: 'info', label: 'Info' },
      ]}
      activeTab={activeTab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: 'SVG' },
      ]}
      actions={onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {activeTab === 'info' ? (
        <FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} />
      ) : activeTab === 'source' ? (
        <MonacoCodePane filePath={file.path} content={file.content} language="xml" loading={loading} />
      ) : (
        <div className="code-viewer__preview-shell">
          {previewSource ? (
            <img className="code-viewer__image-preview" src={previewSource} alt={file.path} />
          ) : (
            <pre className="code-viewer__text-preview">{file.content}</pre>
          )}
        </div>
      )}
    </FileViewerFrame>
  )
}

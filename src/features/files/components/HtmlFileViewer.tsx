// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { MonacoCodePane } from './MonacoCodePane'
import { formatBytes } from './fileViewerFormatting'

type HtmlViewerTab = 'source' | 'info'

interface HtmlFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function HtmlFileViewer({
  file,
  workspacePath = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: HtmlFileViewerProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<HtmlViewerTab>('source')

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'source', label: 'Source' },
        { key: 'info', label: 'Info' },
      ]}
      activeTab={tab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: 'HTML' },
      ]}
      actions={onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {tab === 'source' ? (
        <MonacoCodePane filePath={file.path} content={file.content} language="html" loading={loading} />
      ) : (
        <FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} />
      )}
    </FileViewerFrame>
  )
}

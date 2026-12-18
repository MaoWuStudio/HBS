// SPDX-License-Identifier: MPL-2.0
import { AlertTriangle } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { WorkbenchStatePanel } from '@/components/layout/WorkbenchStatePanel'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { formatBytes, resolveInlinePreviewSource } from './fileViewerFormatting'

type ImageViewerTab = 'preview' | 'info'

interface ImageFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function ImageFileViewer({
  file,
  workspacePath = null,
  operationContext = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: ImageFileViewerProps) {
  const { t } = useI18n()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)
  const [tab, setTab] = useState<ImageViewerTab>('preview')
  const [extractingOcr, setExtractingOcr] = useState(false)
  const previewSource = useMemo(() => resolveInlinePreviewSource(file), [file])
  const fileKind = file.openKind === 'svg' ? 'SVG' : 'Image'
  const showOcrAction = Boolean(
    file.openKind !== 'svg'
    && workspacePath
    && file.path
    && window.workbench?.extractWorkspaceOcrText,
  )

  const handleExtractOcrText = async () => {
    const workbench = window.workbench
    if (!workspacePath || !file.path || !workbench?.extractWorkspaceOcrText) {
      addToast({ message: t('codeViewer.toast.ocrUnavailable'), type: 'warning' })
      return
    }

    setExtractingOcr(true)
    try {
      const result = operationContext
        ? await workbench.extractWorkspaceOcrText(workspacePath, file.path, operationContext)
        : await workbench.extractWorkspaceOcrText(workspacePath, file.path)
      if (!result.ok || !result.outputRelativePath) {
        addToast({
          message: result.toolAvailable === false
            ? t('codeViewer.toast.ocrUnavailable')
            : t('codeViewer.toast.ocrFailed', {
                message: result.message || t('codeViewer.preview.unavailable.description'),
              }),
          type: result.toolAvailable === false ? 'warning' : 'error',
          duration: 5200,
        })
        return
      }

      addToast({
        message: t('codeViewer.toast.ocrCreated', {
          target: result.outputRelativePath,
        }),
        type: 'success',
        duration: 4200,
      })
      openFileInWorksurface(result.outputRelativePath, 'files')
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.ocrFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setExtractingOcr(false)
    }
  }

  const toolbarActions = (onOpenInSystem || showOcrAction) ? (
    <div className="code-viewer__state-actions">
      {onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      {showOcrAction ? (
        <button type="button" className="code-viewer__state-action" onClick={() => void handleExtractOcrText()} disabled={extractingOcr}>
          <span>{extractingOcr ? t('codeViewer.action.extractingOcrText') : t('codeViewer.action.extractOcrText')}</span>
        </button>
      ) : null}
    </div>
  ) : null

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'preview', label: 'Preview' },
        { key: 'info', label: 'Info' },
      ]}
      activeTab={tab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: fileKind },
      ]}
      actions={toolbarActions}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {tab === 'info' ? (
        <FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} />
      ) : previewSource ? (
        <div className="code-viewer__preview-shell">
          <img className="code-viewer__image-preview" src={previewSource} alt={file.path} />
        </div>
      ) : (
        <div className="code-viewer__preview-shell">
          <WorkbenchStatePanel
            icon={<AlertTriangle size={18} />}
            title={t('codeViewer.preview.unavailable.title')}
            description={t('codeViewer.preview.unavailable.description')}
            tone="warning"
          />
        </div>
      )}
    </FileViewerFrame>
  )
}

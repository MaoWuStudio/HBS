// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { formatBytes } from './fileViewerFormatting'

interface FileFallbackViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function FileFallbackViewer({
  file,
  workspacePath = null,
  operationContext = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: FileFallbackViewerProps) {
  const { t } = useI18n()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)
  const [convertingStructure, setConvertingStructure] = useState(false)
  const showStructureAction = Boolean(
    workspacePath
    && file.path
    && file.extension.toLowerCase() === '.pptx'
    && window.workbench?.convertWorkspaceDocumentStructure,
  )
  const message = (() => {
    if (file.fallbackReason === 'too-large') {
      return {
        title: t('codeViewer.preview.largeFile.title'),
        description: typeof file.maxReadableBytes === 'number'
          ? t('codeViewer.preview.largeFile.descriptionWithLimit', { size: formatBytes(file.maxReadableBytes) })
          : t('codeViewer.preview.largeFile.description'),
      }
    }
    if (file.fallbackReason === 'binary') {
      return {
        title: t('codeViewer.preview.binary.title'),
        description: t('codeViewer.preview.binary.description'),
      }
    }

    return {
      title: t('codeViewer.preview.unavailable.title'),
      description: t('codeViewer.preview.unavailable.description'),
    }
  })()

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'info', label: 'Info' },
      ]}
      activeTab="info"
      onTabChange={() => undefined}
      metaItems={[
        { key: 'mime', content: file.mimeType || 'application/octet-stream' },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: file.openKind },
      ]}
      actions={(onOpenInSystem || showStructureAction) ? (
        <div className="code-viewer__state-actions">
          {onOpenInSystem ? (
            <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
              <span>{t('codeViewer.action.openExternal')}</span>
            </button>
          ) : null}
          {showStructureAction ? (
            <button
              type="button"
              className="code-viewer__state-action"
              onClick={() => {
                const workbench = window.workbench
                if (!workspacePath || !file.path || !workbench?.convertWorkspaceDocumentStructure) {
                  addToast({ message: t('codeViewer.toast.documentStructureUnavailable'), type: 'warning' })
                  return
                }
                setConvertingStructure(true)
                const convert = operationContext
                  ? workbench.convertWorkspaceDocumentStructure(workspacePath, file.path, operationContext)
                  : workbench.convertWorkspaceDocumentStructure(workspacePath, file.path)
                void convert
                  .then((result) => {
                    if (!result.ok || !result.outputRelativePath) {
                      addToast({
                        message: result.toolAvailable === false
                          ? t('codeViewer.toast.documentStructureUnavailable')
                          : t('codeViewer.toast.documentStructureFailed', {
                              message: result.message || t('codeViewer.preview.unavailable.description'),
                            }),
                        type: result.toolAvailable === false ? 'warning' : 'error',
                        duration: 5200,
                      })
                      return
                    }
                    addToast({
                      message: t('codeViewer.toast.documentStructureCreated', {
                        target: result.outputRelativePath,
                      }),
                      type: 'success',
                      duration: 4800,
                    })
                    openFileInWorksurface(result.outputRelativePath, 'files')
                  })
                  .catch((error) => {
                    addToast({
                      message: t('codeViewer.toast.documentStructureFailed', {
                        message: error instanceof Error ? error.message : String(error),
                      }),
                      type: 'error',
                      duration: 5200,
                    })
                  })
                  .finally(() => {
                    setConvertingStructure(false)
                  })
              }}
              disabled={convertingStructure}
            >
              <span>{convertingStructure ? t('codeViewer.action.convertingDocumentStructure') : t('codeViewer.action.convertDocumentStructure')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      <FileInfoPanel
        file={file}
        fileKind={file.openKind}
        workspacePath={workspacePath}
        onOpenInSystem={onOpenInSystem}
        message={message}
      />
    </FileViewerFrame>
  )
}

// SPDX-License-Identifier: MPL-2.0
import { AlertTriangle } from 'lucide-react'
import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import { WorkbenchStatePanel } from '@/components/layout/WorkbenchStatePanel'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import type { FileViewerMetaItem } from './FileViewerFrame'
import { DocumentPreviewControls, DocumentPreviewInfo, type DocumentPreviewAction } from './DocumentPreviewControls'
import { OFFICE_LAYOUT_MESSAGES } from '@shared/i18n/catalogs/office-layout'

const PdfDocumentPreview = lazy(() => import('./PdfDocumentPreview').then(module => ({ default: module.PdfDocumentPreview })))
import { formatBytes, resolveInlinePreviewSource } from './fileViewerFormatting'

interface PdfFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

export function PdfFileViewer({
  file,
  workspacePath = null,
  operationContext = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: PdfFileViewerProps) {
  const { t, locale } = useI18n()
  const copy = OFFICE_LAYOUT_MESSAGES[locale]
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)
  const [info, setInfo] = useState(false)
  const [extractingOcr, setExtractingOcr] = useState(false)
  const [convertingStructure, setConvertingStructure] = useState(false)
  const previewSource = useMemo(() => resolveInlinePreviewSource(file), [file])
  const [renewedSource, setRenewedSource] = useState<{ base: string | null; url: string } | null>(null)
  const refreshSource = workspacePath ? async () => {
    const next = await window.workbench.readWorkspaceFile(workspacePath, file.path, operationContext)
    if (!next.previewUrl) throw new Error(t('codeViewer.preview.unavailable.description'))
    setRenewedSource({ base: previewSource, url: next.previewUrl })
  } : undefined
  const showOcrAction = Boolean(
    workspacePath
    && file.path
    && window.workbench?.extractWorkspaceOcrText,
  )
  const showStructureAction = Boolean(
    workspacePath
    && file.path
    && window.workbench?.convertWorkspaceDocumentStructure,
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
        message: result.searchablePdfRelativePath
          ? t('codeViewer.toast.ocrCreatedWithSearchablePdf', {
              target: result.outputRelativePath,
              pdfTarget: result.searchablePdfRelativePath,
            })
          : t('codeViewer.toast.ocrCreated', {
              target: result.outputRelativePath,
            }),
        type: 'success',
        duration: 4800,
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

  const handleConvertStructure = async () => {
    const workbench = window.workbench
    if (!workspacePath || !file.path || !workbench?.convertWorkspaceDocumentStructure) {
      addToast({ message: t('codeViewer.toast.documentStructureUnavailable'), type: 'warning' })
      return
    }

    setConvertingStructure(true)
    try {
      const result = operationContext
        ? await workbench.convertWorkspaceDocumentStructure(workspacePath, file.path, operationContext)
        : await workbench.convertWorkspaceDocumentStructure(workspacePath, file.path)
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
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.documentStructureFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setConvertingStructure(false)
    }
  }

  const extraActions = (): DocumentPreviewAction[] => [
    { label: copy.info, click: () => setInfo(true) },
    ...(onOpenInSystem ? [{ label: t('codeViewer.action.openExternal'), click: onOpenInSystem }] : []),
    ...(showOcrAction ? [{ label: extractingOcr ? t('codeViewer.action.extractingOcrText') : t('codeViewer.action.extractOcrText'), click: () => { void handleExtractOcrText() }, disabled: extractingOcr }] : []),
    ...(showStructureAction ? [{ label: convertingStructure ? t('codeViewer.action.convertingDocumentStructure') : t('codeViewer.action.convertDocumentStructure'), click: () => { void handleConvertStructure() }, disabled: convertingStructure }] : []),
  ]
  return <div className="document-preview" aria-busy={loading}>
    {previewSource ? <Suspense fallback={<div className="document-preview-state">{copy.pdfLoading}</div>}><PdfDocumentPreview source={renewedSource?.base === previewSource ? renewedSource.url : previewSource} documentKey={JSON.stringify([workspacePath, file.path, file.lastModifiedAt, file.byteLength])} title={file.path} extraActions={extraActions} headerActions={headerActions} onRefresh={refreshSource} /></Suspense>
      : <><DocumentPreviewControls title={file.path} getActions={extraActions} headerActions={headerActions} /><WorkbenchStatePanel icon={<AlertTriangle size={18} />} title={t('codeViewer.preview.unavailable.title')} description={t('codeViewer.preview.unavailable.description')} tone="warning" /></>}
    {info ? <DocumentPreviewInfo onClose={() => setInfo(false)}><p>{file.mimeType} · {formatBytes(file.byteLength)}</p><FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} /></DocumentPreviewInfo> : null}
    {statusBarItems.length ? <div className="document-preview-metadata">{statusBarItems.map(item => <span key={item.key}>{item.content}</span>)}</div> : null}
  </div>
}

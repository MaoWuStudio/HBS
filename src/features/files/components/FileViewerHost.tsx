// SPDX-License-Identifier: MPL-2.0
import { AlertTriangle, FileCode2, Loader2, RefreshCw } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { WorkbenchStatePanel } from '@/components/layout/WorkbenchStatePanel'
import { useI18n } from '@/i18n/I18nProvider'
import { resolveCustomFileEditor } from '@/features/files/customFileEditors'
import { resolveFileOpenStrategy } from '@/features/files/fileOpenRegistry'
import type { FileOpenStrategy, WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import type { FileViewerMetaItem } from './FileViewerFrame'
import { CodeViewer } from './CodeViewer'
import type { MonacoCodePaneController } from './MonacoCodePane'
import { CsvFileViewer } from './CsvFileViewer'
import { FileFallbackViewer } from './FileFallbackViewer'
import { HtmlFileViewer } from './HtmlFileViewer'
import { ImageFileViewer } from './ImageFileViewer'
import { LargeTextFileViewer } from './LargeTextFileViewer'
import { MediaFileViewer } from './MediaFileViewer'
import { PdfFileViewer } from './PdfFileViewer'
import { StructuredDataFileViewer } from './StructuredDataFileViewer'
import { SvgFileViewer } from './SvgFileViewer'
import { OfficeFileViewer } from './OfficeFileViewer'
import { useFileAnnotations } from './useFileAnnotations'
import './CodeViewer.css'

interface FileViewerHostProps {
  resourceKey?: string
  workspacePath?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  filePath: string
  file: WorkspaceFileResource | null
  strategy?: FileOpenStrategy | null
  loading?: boolean
  visible?: boolean
  annotationId?: string
  annotationNavigationToken?: number
  error?: string | null
  onRetry?: (() => void) | null
  onOpenInSystem?: (() => void) | null
  onCompatibleCopyCreated?: ((relativePath: string) => void) | null
  focusDescriptor?: {
    title: string
    summary: string
    tone?: 'runtime' | 'diff' | 'chat' | 'files' | 'neutral'
  } | null
  highlightRange?: {
    startLine?: number
    endLine?: number
  }
  editable?: boolean
  initialTextMode?: 'preview' | 'source'
  dirty?: boolean
  onChange?: ((payload: { resourceKey: string; filePath: string; content: string }) => void) | null
  onUndoAvailabilityChange?: ((payload: { resourceKey: string; filePath: string; canUndo: boolean }) => void) | null
  onControllerReady?: ((controller: MonacoCodePaneController | null) => void) | null
  viewerHeaderActions?: ReactNode
  viewerStatusItems?: FileViewerMetaItem[]
}

export function FileViewerHost({
  resourceKey,
  workspacePath = null,
  operationContext = null,
  filePath,
  file,
  strategy: strategyOverride = null,
  loading = false,
  visible = true,
  annotationId,
  annotationNavigationToken,
  error = null,
  onRetry = null,
  onOpenInSystem = null,
  onCompatibleCopyCreated = null,
  focusDescriptor = null,
  highlightRange,
  editable = false,
  initialTextMode,
  dirty = false,
  onChange = null,
  onUndoAvailabilityChange = null,
  onControllerReady = null,
  viewerHeaderActions = null,
  viewerStatusItems = [],
}: FileViewerHostProps) {
  const { t } = useI18n()
  const annotations = useFileAnnotations({ workspacePath, relativePath: filePath, operationContext, resourceKey, file, visible, requestedAnnotationId: annotationId, navigationToken: annotationNavigationToken })
  const headerActions = <>{viewerHeaderActions}{annotations.headerActions}</>
  const wrap = (viewer: ReactNode) => <div className="file-viewer-host">{viewer}{annotations.overlay}</div>
  const strategy = useMemo(
    () => strategyOverride ?? (file ? resolveFileOpenStrategy(file) : null),
    [file, strategyOverride],
  )
  const customEditor = useMemo(
    () => (file && strategy ? resolveCustomFileEditor(file, strategy) : null),
    [file, strategy],
  )
  const showBlockingLoadingState = loading && !file

  const renderedViewer = (!file || !strategy) ? null : (() => {
    if (customEditor) {
      const Viewer = customEditor.Viewer
      return (
        <Viewer
          file={file}
          strategy={strategy}
          loading={loading}
          onOpenInSystem={onOpenInSystem}
        />
      )
    }

    switch (strategy?.viewerId) {
      case 'text':
        return (
          <CodeViewer
            visible={visible}
            resourceKey={resourceKey}
            workspacePath={workspacePath}
            operationContext={operationContext}
            filePath={file.path}
            fileKind={strategy.kind === 'markdown' ? 'markdown' : 'text'}
            fileContent={file.content}
            fileEncoding={file.encoding}
            lastModifiedAt={file.lastModifiedAt}
            editable={editable}
            initialMode={initialTextMode}
            dirty={dirty}
            onChange={onChange}
            onUndoAvailabilityChange={onUndoAvailabilityChange}
            onControllerReady={onControllerReady}
            headerActions={headerActions}
            annotations={annotations.summaries}
            onOpenAnnotation={annotations.open}
            onAnnotate={annotations.annotate}
            contextMetaItems={viewerStatusItems}
            loading={loading}
            focusDescriptor={focusDescriptor}
            highlightRange={highlightRange}
          />
        )
      case 'office':
        return <OfficeFileViewer file={file} resourceKey={resourceKey} workspacePath={workspacePath} operationContext={operationContext} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} onAnnotate={annotations.annotate} visible={visible} />
      case 'large-text':
        return <LargeTextFileViewer file={file} workspacePath={workspacePath} operationContext={operationContext} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'structured':
        return <StructuredDataFileViewer file={file} workspacePath={workspacePath} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'table':
        return <CsvFileViewer file={file} workspacePath={workspacePath} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'image':
        return <ImageFileViewer file={file} workspacePath={workspacePath} operationContext={operationContext} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'html':
        return <HtmlFileViewer file={file} workspacePath={workspacePath} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'svg':
        return <SvgFileViewer file={file} workspacePath={workspacePath} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'pdf':
        return <PdfFileViewer file={file} workspacePath={workspacePath} operationContext={operationContext} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
      case 'media':
        return (
          <MediaFileViewer
            file={file}
            workspacePath={workspacePath}
            operationContext={operationContext}
            loading={loading}
            onRetry={onRetry}
            onOpenInSystem={onOpenInSystem}
            onCompatibleCopyCreated={onCompatibleCopyCreated}
            statusBarItems={viewerStatusItems}
            headerActions={headerActions}
          />
        )
      case 'binary':
      case 'fallback':
      default:
        return <FileFallbackViewer file={file} workspacePath={workspacePath} operationContext={operationContext} loading={loading} onOpenInSystem={onOpenInSystem} statusBarItems={viewerStatusItems} headerActions={headerActions} />
    }
  })()

  if (!filePath) {
    return wrap(
      <div className="code-viewer__state">
        <WorkbenchStatePanel
          icon={<FileCode2 size={18} />}
          title={t('codeViewer.empty.title')}
          description={t('codeViewer.empty.description')}
          tone="neutral"
          footnote={t('codeViewer.footnote.snapshot')}
        />
      </div>
    )
  }

  if (showBlockingLoadingState) {
    return wrap(
      <div className="code-viewer__state">
        <WorkbenchStatePanel
          icon={<Loader2 size={18} className="code-viewer__state-spinner" />}
          title={t('codeViewer.loading.title')}
          description={filePath}
          tone="info"
          footnote={t('codeViewer.footnote.file')}
        />
      </div>
    )
  }

  if (error) {
    return wrap(
      <div className="code-viewer__state">
        <WorkbenchStatePanel
          icon={<AlertTriangle size={18} />}
          title={t('codeViewer.error.title')}
          description={error}
          tone="error"
          actions={onRetry ? (
            <button type="button" className="code-viewer__state-action" onClick={onRetry}>
              <RefreshCw size={14} />
              <span>{t('codeViewer.action.retry')}</span>
            </button>
          ) : undefined}
          footnote={t('codeViewer.footnote.file')}
        />
      </div>
    )
  }

  if (!file || !strategy) {
    return wrap(
      <div className="code-viewer__state">
        <WorkbenchStatePanel
          icon={<AlertTriangle size={18} />}
          title={t('codeViewer.error.title')}
          description={t('codeViewer.preview.unavailable.description')}
          tone="warning"
          footnote={t('codeViewer.footnote.file')}
        />
      </div>
    )
  }

  return wrap(renderedViewer)
}

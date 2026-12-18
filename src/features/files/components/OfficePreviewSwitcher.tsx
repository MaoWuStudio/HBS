// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { lazy, Suspense, useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { Loader2 } from 'lucide-react'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { officeLayoutKind, type OfficeLayoutPreview } from '@shared/workspace/officeLayoutPreview'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { useI18n } from '@/i18n/I18nProvider'
import { OFFICE_LAYOUT_MESSAGES } from '@shared/i18n/catalogs/office-layout'
import { DocxFilePreview } from './DocxFilePreview'
import { DocumentPreviewControls, DocumentPreviewInfo, DocumentZoomControl, DocumentZoomDialog, type DocumentPreviewAction, type DocumentPreviewHandle, type DocumentZoom } from './DocumentPreviewControls'
import './OfficePreviewSwitcher.css'

const PdfDocumentPreview = lazy(() => import('./PdfDocumentPreview').then(module => ({ default: module.PdfDocumentPreview })))
type Mode = 'content' | 'layout' | 'print'

export function OfficePreviewSwitcher({ file, workspacePath, attachmentSource, operationContext, visible = true, content, onModeChange, onOpenInSystem, toolbarHost, ref, contentActions, headerActions }: {
  file: WorkspaceFileResource; workspacePath?: string | null; attachmentSource?: ChatAttachmentPreviewSource
  operationContext?: WorkspaceFileOperationContext | null; visible?: boolean; content: (visible: boolean) => ReactNode
  onModeChange?: () => void; onOpenInSystem?: (() => void) | null; toolbarHost?: HTMLElement | null
  ref?: Ref<DocumentPreviewHandle>; contentActions?: () => DocumentPreviewAction[]; headerActions?: ReactNode
}) {
  const { t, locale } = useI18n(), copy = OFFICE_LAYOUT_MESSAGES[locale]
  const kind = officeLayoutKind(file.path)
  const [mode, setMode] = useState<Mode>(!kind || kind === 'excel' ? 'content' : 'layout')
  const [generation, setGeneration] = useState(0), [backendGeneration, setBackendGeneration] = useState(0)
  const [zoom, setZoom] = useState<DocumentZoom>('auto'), [info, setInfo] = useState(false), [printRequest, setPrintRequest] = useState(0)
  const [zoomDialog, setZoomDialog] = useState(false)
  const printSequence = useRef(0)
  const [state, setState] = useState<{ key: string; generation: number; status: 'loading' | 'ready' | 'failed' | 'cancelled'; result?: OfficeLayoutPreview; error?: string }>()
  const request = useRef<string | undefined>(undefined), forceNext = useRef(false)
  const pdf = useRef<DocumentPreviewHandle>(null), latestState = useRef(state); latestState.current = state
  const identity = JSON.stringify([workspacePath, file.path, file.lastModifiedAt, file.byteLength, operationContext, attachmentSource])
  useEffect(() => { setPrintRequest(0) }, [identity, visible])
  const backendPreview = mode === 'print' || mode === 'layout' && kind !== 'word'
  const source = useRef({ workspacePath, file, operationContext, attachmentSource }); source.current = { workspacePath, file, operationContext, attachmentSource }
  const text = useRef(copy); text.current = copy
  useEffect(() => {
    if (!kind || !backendPreview || !visible) return
    if (latestState.current?.key === identity && latestState.current.generation === backendGeneration && latestState.current.status === 'ready') return
    const id = crypto.randomUUID(); request.current = id
    const options = { requestId: id, refresh: forceNext.current }; forceNext.current = false
    setState(previous => ({ key: identity, generation: backendGeneration, status: 'loading', result: previous?.key === identity ? previous.result : undefined }))
    const current = source.current
    const read = current.attachmentSource
      ? window.workbench.readChatAttachmentOfficeLayout(current.attachmentSource, options)
      : current.workspacePath ? window.workbench.readWorkspaceOfficeLayout(current.workspacePath, current.file.path, options, current.operationContext)
        : Promise.reject(new Error(text.current.unavailable))
    void read.then(result => { if (request.current === id) setState({ key: identity, generation: backendGeneration, status: 'ready', result }) })
      .catch(error => { if (request.current === id) setState({ key: identity, generation: backendGeneration, status: 'failed', error: (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '') }) })
      .finally(() => { if (request.current === id) request.current = undefined })
    return () => { if (request.current === id) request.current = undefined; void window.workbench.cancelWorkspaceOfficePreview(id).catch(() => {}) }
  }, [kind, backendPreview, visible, identity, backendGeneration])
  const current = state?.key === identity ? state : undefined
  const brokerFailure = current?.status === 'failed' && /runtime_command_broker_/u.test(current.error ?? '')
  const switchMode = (next: Mode) => { onModeChange?.(); setInfo(false); setZoomDialog(false); setPrintRequest(0); setMode(next) }
  const refresh = (force = false) => {
    if (backendPreview) { forceNext.current = force; setBackendGeneration(value => value + 1) }
    else setGeneration(value => value + 1)
  }
  const cancel = () => {
    setPrintRequest(0)
    const active = request.current; request.current = undefined
    if (active) void window.workbench.cancelWorkspaceOfficePreview(active).catch(() => {})
    setState({ key: identity, generation: backendGeneration, status: 'cancelled' })
  }
  const extraActions = (): DocumentPreviewAction[] => [
    ...(kind === 'word' && mode === 'layout' ? [{ label: copy.zoom, click: () => setZoomDialog(true) }] : []),
    ...(backendPreview && current?.status === 'loading' ? [{ label: copy.cancel, click: cancel }] : []),
    ...(mode === 'content' ? contentActions?.() ?? [] : backendPreview && current?.result ? [] : [{ label: copy.refresh, click: () => refresh() }]),
    ...(backendPreview ? [{ label: copy.regenerate, click: () => refresh(true), disabled: current?.status === 'loading' }] : []),
    ...(onOpenInSystem ? [{ label: t('codeViewer.action.openExternal'), click: onOpenInSystem }] : []),
    { label: copy.info, click: () => setInfo(true) },
  ]
  const getActions = (): DocumentPreviewAction[] => backendPreview && current?.result && pdf.current ? pdf.current.getActions() : [
    ...(kind === 'word' && mode === 'layout' ? [{ label: copy.printAction, click: () => { switchMode('print'); setPrintRequest(++printSequence.current) } }] : []),
    ...extraActions(),
  ]
  useImperativeHandle(ref, () => ({ getActions }))
  const viewControl = kind ? <ThemedSelect aria-label={copy.views} value={mode} onChange={event => switchMode(event.target.value as Mode)}>
    <option value="content">{kind === 'excel' ? t('officePreview.sheet') : copy.content}</option>
    <option value="layout">{kind === 'excel' ? copy.print : copy.layout}</option>
    {kind === 'word' ? <option value="print">{copy.print}</option> : null}
  </ThemedSelect> : null
  const pdfReady = backendPreview && current?.result
  return <div className="document-preview office-preview-switcher">
    {!pdfReady ? <DocumentPreviewControls title={file.path} toolbarHost={toolbarHost} getActions={getActions} headerActions={headerActions}>
      {viewControl}{mode === 'layout' && kind === 'word' ? <DocumentZoomControl value={zoom} onChange={setZoom} /> : null}
    </DocumentPreviewControls> : null}
    <div className="office-preview-switcher__content" hidden={mode !== 'content'}>{content(visible && mode === 'content')}</div>
    {kind === 'word' ? <div className="office-preview-switcher__layout" hidden={mode !== 'layout'}>
      <DocxFilePreview file={file} workspacePath={workspacePath} attachmentSource={attachmentSource} operationContext={operationContext} visible={visible && mode === 'layout'} generation={generation} zoom={zoom} />
    </div> : null}
    {current?.result ? <div className="office-preview-switcher__layout" hidden={!backendPreview}>
      <Suspense fallback={<div className="document-preview-state" role="status">{copy.pdfLoading}</div>}><PdfDocumentPreview ref={pdf} source={current.result.previewUrl} documentKey={current.result.sourceHash} title={file.path} visible={visible && backendPreview} toolbarHost={backendPreview ? toolbarHost : null} controls={viewControl} extraActions={extraActions} headerActions={headerActions} printRequest={printRequest} onPrintRequestHandled={handled => setPrintRequest(pending => pending === handled ? 0 : pending)} onRefresh={() => refresh()} /></Suspense>
      {backendPreview && current.status === 'loading' ? <div className="document-preview-status" role="status">{copy.loading}</div> : null}
    </div> : backendPreview ? <div className="office-preview-switcher__state" role={current?.status === 'failed' ? 'alert' : 'status'}>
      <div className="office-preview-switcher__state-card">
        {(!current || current.status === 'loading') && <Loader2 size={20} className="office-preview-switcher__spinner" aria-hidden="true" />}
        <div className="office-preview-switcher__state-title">
          {current?.status === 'failed' ? (brokerFailure ? copy.engineFailed : current.error) : current?.status === 'cancelled' ? copy.cancelled : copy.loading}
        </div>
        {brokerFailure && (
          <details className="office-preview-switcher__diagnostics">
            <summary>{copy.diagnostics}</summary>
            <code>{current?.error}</code>
          </details>
        )}
        {(!current || current.status === 'loading') && (
          <div className="office-preview-switcher__state-hint">{copy.loadingHint}</div>
        )}
        <div className="office-preview-switcher__state-actions">
          <button type="button" className="office-preview-switcher__btn office-preview-switcher__btn--primary" onClick={() => switchMode('content')}>
            {copy.switchToContent}
          </button>
          {(current?.status === 'failed' || current?.status === 'cancelled') && (
            <button type="button" className="office-preview-switcher__btn" onClick={() => refresh()}>
              {copy.retry}
            </button>
          )}
          {(!current || current.status === 'loading') && (
            <button type="button" className="office-preview-switcher__btn" onClick={cancel}>
              {copy.cancel}
            </button>
          )}
        </div>
      </div>
    </div> : null}
    {info ? <DocumentPreviewInfo onClose={() => setInfo(false)}><p>{file.path}</p><p>{kind === 'word' ? mode === 'print' ? copy.wordPrint : copy.word : kind ? copy[kind] : t('officePreview.readonly')}</p>{current?.result?.notice ? <p>{current.result.notice}</p> : null}</DocumentPreviewInfo> : null}
    {zoomDialog ? <DocumentZoomDialog value={zoom} onChange={setZoom} onClose={() => setZoomDialog(false)} /> : null}
  </div>
}

// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { OFFICE_LAYOUT_MESSAGES } from '@shared/i18n/catalogs/office-layout'
import { useI18n } from '@/i18n/I18nProvider'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useWorkbenchStore } from '@/store'
import type { DocumentZoom } from './DocumentPreviewControls'

// Documents have their own CSS and untrusted relationships. Render into a scriptless
// frame whose CSP disallows network/file resources, navigation and embedded objects.
const frameDocument = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"><style>body{margin:0;background:transparent}#pages{padding:18px;width:max-content;min-width:100%;box-sizing:border-box}#pages>div{position:relative;overflow:clip;margin:0 auto}.docx-wrapper{background:transparent!important;padding:6px!important;width:max-content;position:relative;left:50%;translate:-50% 0;transform-origin:top center;will-change:transform}.docx-wrapper>section.docx{margin-bottom:20px!important;box-shadow:0 1px 5px #00000012,0 0 0 1px #0000000a!important}section.docx:last-child{margin-bottom:0!important}</style></head><body><div id="styles"></div><main id="pages"></main></body></html>`

export function DocxFilePreview({ file, workspacePath, attachmentSource, operationContext, visible, generation, zoom = 'auto' }: {
  file: WorkspaceFileResource
  workspacePath?: string | null
  attachmentSource?: ChatAttachmentPreviewSource
  operationContext?: WorkspaceFileOperationContext | null
  visible: boolean
  generation: number
  zoom?: DocumentZoom
}) {
  const { locale } = useI18n()
  const copy = OFFICE_LAYOUT_MESSAGES[locale]
  const frame = useRef<HTMLIFrameElement>(null)
  const [loaded, setLoaded] = useState(0)
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: true })
  const identity = JSON.stringify([workspacePath, file.path, file.lastModifiedAt, file.byteLength, attachmentSource, operationContext])
  const source = useRef({ file, workspacePath, attachmentSource, operationContext })
  const zoomRef = useRef(zoom); zoomRef.current = zoom
  const fit = useRef<() => void>(() => {})
  const rendered = useRef('')
  const dimensions = useRef<{ wrapper: HTMLElement; space: HTMLElement; width: number; height: number; pageHeight: number } | null>(null)
  const renderKey = `${identity}\n${generation}`
  source.current = { file, workspacePath, attachmentSource, operationContext }
  useEffect(() => {
    if (!visible || !loaded) return
    const document = frame.current?.contentDocument
    const pages = document?.getElementById('pages'), styles = document?.getElementById('styles')
    if (!document || !pages || !styles) return
    let disposed = false
    const fitPages = () => {
      const size = dimensions.current
      if (!size || !size.width || !size.pageHeight) return
      const value = zoomRef.current
      const widthScale = (document.documentElement.clientWidth - 36) / size.width
      const heightScale = (document.documentElement.clientHeight - 36) / (size.pageHeight + 12)
      const scale = typeof value === 'number' ? value : Math.max(.01, value === 'page' ? Math.min(widthScale, heightScale) : value === 'auto' ? Math.min(1, widthScale) : widthScale)
      size.wrapper.style.transform = `scale(${scale})`
      size.space.style.width = `${Math.ceil(size.width * scale)}px`
      size.space.style.height = `${Math.ceil(size.height * scale)}px`
    }
    const resize = new ResizeObserver(fitPages)
    resize.observe(frame.current!)
    fit.current = fitPages
    const requestId = crypto.randomUUID()
    const openLink = (event: MouseEvent) => {
      // Nodes belong to the preview frame, so parent-window instanceof checks do not apply.
      const anchor = (event.target as Element).closest?.('a')
      if (!anchor) return
      event.preventDefault()
      if (event.button !== 0 && event.button !== 1) return
      const href = anchor.getAttribute('href')?.trim()
      if (!href) return
      if (href.startsWith('#')) {
        let id = href.slice(1)
        try { id = decodeURIComponent(id) } catch { /* Keep literal bookmark names with malformed escapes. */ }
        document.getElementById(id)?.scrollIntoView()
      } else if (/^https?:/iu.test(href)) {
        void openPreferredBrowserLink({ url: href }).catch((cause: unknown) => {
          useWorkbenchStore.getState().addToast({ type: 'error', message: cause instanceof Error ? cause.message : String(cause) })
        })
      }
    }
    document.addEventListener('click', openLink)
    document.addEventListener('auxclick', openLink)
    if (rendered.current === renderKey) {
      fitPages()
      return () => { resize.disconnect(); document.removeEventListener('click', openLink); document.removeEventListener('auxclick', openLink) }
    }
    const scroll = { top: document.documentElement.scrollTop, left: document.documentElement.scrollLeft }
    setState({ busy: true })
    const current = source.current
    const read = current.attachmentSource
      ? window.workbench.readChatAttachmentOfficePreview(current.attachmentSource, { requestId, mode: 'docx' })
      : current.workspacePath ? window.workbench.readWorkspaceOfficePreview(current.workspacePath, current.file.path, { requestId, mode: 'docx' }, current.operationContext)
        : Promise.reject(new Error('文档预览不可用，请重新打开文件。'))
    void read.then(async result => {
      if (disposed) return
      if (result.kind !== 'docx') throw new Error('Word 预览数据格式无效。')
      const { renderAsync, defaultOptions } = await import('docx-preview')
      if (disposed) return
      // Detached containers prevent stale asynchronous renders overwriting newer files.
      const body = document.createElement('div'), css = document.createElement('div')
      await renderAsync(Uint8Array.fromBase64(result.content), body, css, {
        useBase64URL: true, renderAltChunks: false, ignoreLastRenderedPageBreak: true,
        h: element => document.adoptNode(defaultOptions.h(element)),
      })
      if (disposed) return
      pages.replaceChildren(body); styles.replaceChildren(css)
      const wrapper = body.querySelector<HTMLElement>('.docx-wrapper')
      let pageHeight = 0
      for (const section of body.querySelectorAll<HTMLElement>('section.docx')) pageHeight = Math.max(pageHeight, section.offsetHeight)
      dimensions.current = wrapper ? { wrapper, space: body, width: wrapper.offsetWidth, height: wrapper.offsetHeight, pageHeight } : null
      rendered.current = renderKey
      fitPages()
      document.documentElement.scrollTop = scroll.top; document.documentElement.scrollLeft = scroll.left
      setState({ busy: false })
    }).catch((error: unknown) => {
      if (!disposed) setState({ busy: false, error: `${copy.docxFailed}${error instanceof Error ? error.message : String(error)}` })
    })
    return () => {
      disposed = true
      resize.disconnect()
      document.removeEventListener('click', openLink)
      document.removeEventListener('auxclick', openLink)
      void window.workbench.cancelWorkspaceOfficePreview(requestId).catch(() => undefined)
    }
  }, [identity, visible, loaded, generation, copy.docxFailed])
  useEffect(() => { fit.current() }, [zoom])
  return <>
    {state.busy || state.error ? <div className="office-preview-switcher__state" role={state.error ? 'alert' : 'status'}>{state.error ?? copy.docxLoading}</div> : null}
    <iframe ref={frame} title={`${file.path} · Word 预览`} sandbox="allow-same-origin" srcDoc={frameDocument} onLoad={() => setLoaded(1)} hidden={Boolean(state.error)} />
  </>
}

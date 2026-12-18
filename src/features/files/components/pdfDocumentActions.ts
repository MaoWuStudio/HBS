// SPDX-License-Identifier: MPL-2.0
import { AnnotationMode, type PDFDocumentProxy } from 'pdfjs-dist'

export async function downloadPdf(document: PDFDocumentProxy, name: string): Promise<void> {
  const bytes = document.annotationStorage.size ? await document.saveDocument() : await document.getData()
  const contents = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
  const url = URL.createObjectURL(new Blob([contents], { type: 'application/pdf' }))
  const link = window.document.createElement('a')
  link.href = url; link.download = (name.split(/[\\/]/u).at(-1) ?? name).replace(/\.[^.]+$/u, '') + '.pdf'
  link.click()
  // The download consumes the URL asynchronously in Chromium.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** Print the original page dimensions, including edited form values, in an isolated document. */
export async function printPdf(pdf: PDFDocumentProxy, signal: AbortSignal, progress: (page: number, count: number) => void): Promise<void> {
  const printAnnotationStorage = pdf.annotationStorage.print
  const frame = document.createElement('iframe'), urls: string[] = []
  frame.title = 'Print'; frame.style.cssText = 'position:fixed;left:-10000px;width:1px;height:1px;border:0'
  document.body.append(frame)
  const target = frame.contentDocument!
  const paperSizes = new Map<string, string>()
  const style = target.createElement('style')
  style.textContent = 'body{margin:0}img{display:block;break-after:page}img:last-child{break-after:auto}'
  target.head.append(style)
  try {
    for (let index = 1; index <= pdf.numPages; index++) {
      signal.throwIfAborted(); progress(index, pdf.numPages)
      const page = await pdf.getPage(index), viewport = page.getViewport({ scale: 150 / 72 })
      const size = page.getViewport({ scale: 1 }), canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height)
      const task = page.render({ canvas, viewport, intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE, printAnnotationStorage })
      const cancel = () => task.cancel()
      signal.addEventListener('abort', cancel, { once: true })
      try { signal.throwIfAborted(); await task.promise } finally { signal.removeEventListener('abort', cancel) }
      signal.throwIfAborted()
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Unable to prepare print page.')), 'image/png'))
      canvas.width = canvas.height = 0
      const url = URL.createObjectURL(blob); urls.push(url)
      const image = target.createElement('img')
      const paper = `${size.width}pt ${size.height}pt`
      const name = paperSizes.get(paper) ?? `p${index}`
      paperSizes.set(paper, name)
      image.style.cssText = `page:${name};width:${size.width}pt;height:${size.height}pt`
      image.src = url; target.body.append(image); await image.decode()
    }
    signal.throwIfAborted()
    style.textContent += Array.from(paperSizes, ([size, name]) => `@page ${name}{size:${size};margin:0}`).join('\n')
    await new Promise<void>((resolve, reject) => {
      const done = () => { signal.removeEventListener('abort', abort); resolve() }
      const abort = () => { frame.contentWindow?.removeEventListener('afterprint', done); reject(signal.reason) }
      frame.contentWindow!.addEventListener('afterprint', done, { once: true })
      signal.addEventListener('abort', abort, { once: true })
      frame.contentWindow!.focus(); frame.contentWindow!.print()
    })
  } finally { frame.remove(); urls.forEach(url => URL.revokeObjectURL(url)) }
}

// SPDX-License-Identifier: MPL-2.0
import DOMPurify from 'dompurify'
import { useEffect, useState } from 'react'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { usePrototypeUi } from '../shell/PrototypeUi'

// Keep provider CSS inside the frame. Only the parent can handle navigation.
// Load this fixed document before inserting any untrusted content.
const frameDocument = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>body{margin:0;display:flow-root}</style><body></body>`

export function GoogleSearchSuggestions({ html, sessionId }: { html: string; sessionId?: string }) {
  const { notify } = usePrototypeUi()
  const [doc, setDoc] = useState<Document | null>(null)
  useEffect(() => {
    const frame = doc?.defaultView?.frameElement
    if (!doc || !frame) return
    const content = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true, FORCE_BODY: true,
      ALLOWED_TAGS: ['style', 'div', 'span', 'a', 'img', 'svg', 'g', 'path', 'circle', 'rect', 'defs', 'clipPath', 'title'],
      FORBID_ATTR: ['ping', 'download', 'target', 'xlink:href', 'srcset', 'autofocus'],
    })
    if (!content) {
      doc.body.replaceChildren()
      return
    }
    for (const link of content.querySelectorAll('a')) {
      const href = link.getAttribute('href') ?? ''
      const url = URL.parse(href)
      if (url?.protocol !== 'https:' || url.username || url.password) link.removeAttribute('href')
    }
    const open = (event: MouseEvent) => {
      event.preventDefault()
      if (event.button !== 0 && event.button !== 1) return
      const url = (event.target as Element).closest?.('a')?.getAttribute('href')
      if (url) void openPreferredBrowserLink({ url, sessionId }).catch(error => notify(String(error), 'error'))
    }
    doc.addEventListener('click', open)
    doc.addEventListener('auxclick', open)
    doc.body.replaceChildren(content)
    const size = new ResizeObserver(() => frame.setAttribute('height', String(Math.ceil(doc.body.getBoundingClientRect().height))))
    size.observe(doc.body)
    return () => {
      size.disconnect()
      doc.removeEventListener('click', open)
      doc.removeEventListener('auxclick', open)
    }
  }, [doc, html, notify, sessionId])

  return <iframe title="Google Search" sandbox="allow-same-origin" srcDoc={frameDocument}
    referrerPolicy="no-referrer" width="100%" height="0" style={{ display: 'block', border: 0 }}
    onLoad={event => setDoc(event.currentTarget.contentDocument)} />
}

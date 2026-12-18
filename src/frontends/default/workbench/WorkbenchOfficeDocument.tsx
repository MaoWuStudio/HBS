// SPDX-License-Identifier: MPL-2.0
import { createElement, type ReactNode } from 'react'
import type { OfficeDocumentNode } from '@shared/workspace/officeFilePreview'
import { useWorkbenchStore } from '@/store'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { BlocksTemplate, type BlocksTemplateValues } from '../templates/BlocksTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { OfficePreviewWarnings } from '@/features/files/components/OfficePreviewWarnings'

function Nodes({ nodes }: { nodes: readonly OfficeDocumentNode[] }) {
  const uiText = usePrototypeText()
  return <>{nodes.map((node, index): ReactNode => {
    if (node.type === 'text') return node.text
    const children = <Nodes nodes={node.children} />
    if (node.tag === 'img') return node.src ? <img key={index} src={node.src} alt={node.alt ?? ''} style={{ maxWidth: '100%' }} /> : <span key={index}>{node.alt || uiText('图片未提供')}</span>
    if (node.tag === 'br' || node.tag === 'hr') return createElement(node.tag, { key: index })
    if (node.tag === 'a') return node.href ? <a key={index} href={node.href} onClick={(event) => { if (node.href && /^https?:/iu.test(node.href)) { event.preventDefault(); void openPreferredBrowserLink({ url: node.href }).catch((failure) => useWorkbenchStore.getState().addToast({ type: 'error', message: String(failure) })) } }}>{children}</a> : <span key={index}>{children}</span>
    if (node.tag === 'table') {
      const groups: ReactNode[] = []
      let rows: OfficeDocumentNode[] = []
      const flush = () => { if (rows.length) { groups.push(<tbody key={`rows-${groups.length}`}><Nodes nodes={rows} /></tbody>); rows = [] } }
      for (const child of node.children) {
        if (child.type === 'element' && child.tag === 'tr') rows.push(child)
        else { flush(); groups.push(<Nodes key={`part-${groups.length}`} nodes={[child]} />) }
      }
      flush()
      return <table key={index}>{groups}</table>
    }
    if (node.tag === 'h1') return <BlocksTemplate key={index} values={{ width: '100%', pad: '0', font: 'inherit', zoom: 1, hasTitle: true, title: children }} />
    if (node.tag === 'p' || /^h[2-6]$/u.test(node.tag) || node.tag === 'blockquote') {
      const kind = node.tag === 'p' ? 'isP' : node.tag === 'blockquote' ? 'isQuote' : node.tag === 'h2' ? 'isH2' : 'isH3'
      const value: NonNullable<BlocksTemplateValues['roBlocks']>[number] = { [kind]: true, margin: '0 0 10px', segs: [{ isPlain: true, text: children }] }
      return <BlocksTemplate key={index} values={{ width: '100%', pad: '0', font: 'inherit', zoom: 1, roBlocks: [value] }} />
    }
    return createElement(node.tag, { key: index, ...(node.columnSpan ? { colSpan: node.columnSpan } : {}), ...(node.rowSpan ? { rowSpan: node.rowSpan } : {}) }, children)
  })}</>
}

export function WorkbenchOfficeDocument({ nodes, warnings }: { nodes: readonly OfficeDocumentNode[]; warnings: readonly string[] }) {
  return <div className="prototype-markdown"><Nodes nodes={nodes} /><OfficePreviewWarnings warnings={warnings} /></div>
}

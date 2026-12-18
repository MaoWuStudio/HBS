// SPDX-License-Identifier: MPL-2.0
import { createContext, lazy, memo, Suspense, useCallback, useContext, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { MarkdownContent, markdownNodeText, type MarkdownCodeBlockProps } from '@/components/content/MarkdownContent'
import { MarkdownDiffBlock } from '@/components/content/MarkdownDiffBlock'
import { decodeFileReference, parseMarkdownFileReference, rehypeChatFileReferences } from '@/features/chat/activity/chatRichContent'
import { ChatReferenceWorkspaceContext } from '@/features/chat/attachments/chatReferenceWorkspace'
import { PrototypeWebLink } from './PrototypeWebLink'
import { PrototypeCodeBlock } from './PrototypeCodeBlock'
import { PrototypeFileLink } from './PrototypeFileLink'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import { WorkspaceMarkdownImage } from '@/components/content/WorkspaceMarkdownImage'
import { readWebCitationsForContent, type ProviderWebCitations } from '@shared/providers/providerWebCitations'
import { rehypeProviderWebCitations } from '@/features/chat/attachments/webCitationMarkdown'
import type { WebSource } from '@shared/runtime/readback/webSources'
import { PrototypeCitation } from './PrototypeCitation'
import './PrototypeMarkdown.css'
import { isHongbaoshuProductLinkCandidate } from '@shared/links/codec'
import { useI18n } from '@/i18n/I18nProvider'

const WorkbenchMediaLightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({ default: module.WorkbenchMediaLightbox })))
const ChatPluginCard = lazy(() => import('@/frontends/default/plugins/ChatPluginCard').then((module) => ({ default: module.ChatPluginCard })))

type ExtendedMarkdownComponents = Components & {
  'plugin-card'?: (props: { node?: { properties?: Record<string, unknown> }; 'data-catalog-id'?: string }) => ReactNode
}

const CitationContext = createContext<readonly { source: WebSource; number: number }[]>([])
const CodeContext = createContext<{ workspaceRoot?: string; sessionId?: string; relativePath?: string }>({})
function MarkdownSceneCode({ text, language, highlighted, highlight }: MarkdownCodeBlockProps) {
  const { workspaceRoot, sessionId, relativePath } = useContext(CodeContext)
  if (/^(diff|patch)$/iu.test(language) && text.trim()) return <MarkdownDiffBlock raw={text} preferenceScope={sessionId} fileContext={workspaceRoot && relativePath ? { workspacePath: workspaceRoot, relativePath } : undefined} />
  return <PrototypeCodeBlock text={text} highlighted={highlighted} highlight={highlight} language={language} workspaceRoot={workspaceRoot} preferenceScope={sessionId} />
}

/** `inheritTypography`：段落和列表不用块渲染自带的 14px / 主文字色，跟随外层容器（思考正文的淡色样式）。 */
export const PrototypeMarkdown = memo(function PrototypeMarkdown({ content, cacheSyntax, workspaceRoot, relativePath, sessionId, citations, citationSourceOrder, onNavigateLink, renderHeadingAnchor, inheritTypography = false }: { content: string; cacheSyntax?: boolean; workspaceRoot?: string; relativePath?: string; sessionId?: string; citations?: ProviderWebCitations; citationSourceOrder?: readonly WebSource[]; onNavigateLink?: (href: string) => boolean; renderHeadingAnchor?: (heading: string) => ReactNode; inheritTypography?: boolean }) {
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null)
  const fileContext = useMemo(() => workspaceRoot && relativePath ? { workspacePath: workspaceRoot, relativePath } : undefined, [workspaceRoot, relativePath])
  const admitted = useMemo(() => readWebCitationsForContent(citations, content), [citations, content])
  const citationSources = useMemo(() => {
    const numbers = new Map<string, number>()
    for (const source of citationSourceOrder ?? []) if (!numbers.has(source.id)) numbers.set(source.id, numbers.size + 1)
    return (admitted?.citations ?? []).map((citation) => { if (!numbers.has(citation.source.id)) numbers.set(citation.source.id, numbers.size + 1); return { source: citation.source, number: numbers.get(citation.source.id)! } })
  }, [admitted, citationSourceOrder])
  const hasAdmittedCitations = Boolean(admitted?.citations.length)
  const citationContent = hasAdmittedCitations ? content : ''
  const rehypePlugins = useMemo(() => {
    const plugins: NonNullable<ComponentProps<typeof MarkdownContent>['rehypePlugins']> = [[rehypeChatFileReferences, { fileContext }]]
    if (admitted?.citations.length) plugins.unshift([rehypeProviderWebCitations, { text: citationContent, citations: admitted }])
    return plugins
  }, [admitted, citationContent, fileContext])
  const codeContext = useMemo(() => ({ workspaceRoot, relativePath, sessionId }), [workspaceRoot, relativePath, sessionId])
  const components = useMemo<ExtendedMarkdownComponents>(() => ({
    ...(renderHeadingAnchor && {
      h2: ({ node: _node, children, ...props }) => <h2 {...props}>{children}{renderHeadingAnchor(markdownNodeText(children))}</h2>,
      h3: ({ node: _node, children, ...props }) => <h3 {...props}>{children}{renderHeadingAnchor(markdownNodeText(children))}</h3>,
    } satisfies Components),
    'plugin-card': ({ node, 'data-catalog-id': attrCatalogId }) => {
      if (fileContext) return null
      const raw = node?.properties?.dataCatalogId ?? attrCatalogId
      const catalogId = typeof raw === 'string' ? raw.trim() : ''
      if (!catalogId) return null
      return <Suspense fallback={null}><ChatPluginCard catalogId={catalogId} /></Suspense>
    },
    span: function CitationSpan({ node, children, ...props }) {
      const sources = useContext(CitationContext)
      const index = node?.properties.dataHbsSourceCitation
      const citation = typeof index === 'string' && /^\d+$/u.test(index) ? sources[Number(index)] : undefined
      return citation ? <PrototypeCitation {...citation} sessionId={sessionId} /> : <span {...props}>{children}</span>
    },
    img: function MarkdownImage({ alt, src, width, height, title }) {
      const { t } = useI18n()
      const label = alt || t('prototype.chat.image')
      const safe = resolveSafeMarkdownImageSource(src)
      if (safe) {
        return (
          <img
            src={safe}
            alt={label}
            width={width}
            height={height}
            title={title}
            loading="lazy"
            onClick={() => setLightboxImage({ src: safe, name: label })}
            style={{ cursor: 'zoom-in' }}
          />
        )
      }
      const reference = fileContext && typeof src === 'string' ? parseMarkdownFileReference(src, label, fileContext) : null
      if (reference && fileContext) return <WorkspaceMarkdownImage workspacePath={fileContext.workspacePath} relativePath={reference.path} alt={label} width={width} height={height} title={title} />
      return <span role="img" aria-label={label}>{label}</span>
    },
    a: ({ href = '', children, node, ...props }) => {
      if (isHongbaoshuProductLinkCandidate(href)) return <a {...props} href={href} onClick={(event) => {
        event.preventDefault(); void window.workbench.openProductAddress(href)
      }}>{children}</a>
      if (onNavigateLink) return <PrototypeWebLink {...props} href={href} sessionId={sessionId} onNavigateLink={onNavigateLink}>{children}</PrototypeWebLink>
      const raw = node?.properties.dataHbsRef
      const reference = typeof raw === 'string' ? decodeFileReference(raw) : typeof node?.properties.href === 'string' ? parseMarkdownFileReference(node.properties.href, markdownNodeText(children), fileContext) : null
      if (reference) {
        const link = <PrototypeFileLink reference={{ ...reference, ...(workspaceRoot ? { workspacePath: workspaceRoot } : {}) }} label={markdownNodeText(children)} variant={Array.isArray(node?.properties.className) && node.properties.className.includes('hbs-fileref-code') ? 'code' : undefined} />
        return props.id ? <span id={props.id} tabIndex={props.tabIndex}>{link}</span> : link
      }
      return <PrototypeWebLink {...props} href={href} sessionId={sessionId}>{children}</PrototypeWebLink>
    },
  }), [fileContext, sessionId, workspaceRoot, onNavigateLink, renderHeadingAnchor])
  const transformUrl = useCallback((url: string, key: string) => key === 'src' ? resolveSafeMarkdownImageSource(url) ?? (fileContext && parseMarkdownFileReference(url, undefined, fileContext) ? url : '') : isHongbaoshuProductLinkCandidate(url) ? url : defaultUrlTransform(url), [fileContext])
  return <ChatReferenceWorkspaceContext.Provider value={workspaceRoot}><CitationContext.Provider value={citationSources}><CodeContext.Provider value={codeContext}><div className={inheritTypography ? 'prototype-markdown prototype-markdown--inherit' : 'prototype-markdown'}><MarkdownContent documentOffsets={hasAdmittedCitations} cacheSyntax={cacheSyntax} text={content} filePreview={Boolean(fileContext)} rehypePlugins={rehypePlugins} components={components} codeBlock={MarkdownSceneCode} deferCodeHighlight urlTransform={transformUrl} /></div>{lightboxImage && <Suspense fallback={null}><WorkbenchMediaLightbox items={[{ id: lightboxImage.src, kind: 'image', name: lightboxImage.name, src: lightboxImage.src }]} onClose={() => setLightboxImage(null)} /></Suspense>}</CodeContext.Provider></CitationContext.Provider></ChatReferenceWorkspaceContext.Provider>
})

// SPDX-License-Identifier: MPL-2.0
import { createContext, lazy, memo, Suspense, useContext, useMemo, type ReactNode } from 'react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { MarkdownContent, markdownNodeText, type MarkdownCodeBlockProps } from '@/components/content/MarkdownContent'
import { MarkdownDiffBlock } from '@/components/content/MarkdownDiffBlock'
import { ImageOff } from 'lucide-react'
import { useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { CodeBlock } from '@/components/content/CodeBlock'
import { TerminalCommandBoundary } from '@/features/terminal/TerminalCommandBoundary'
import { WorkspaceMarkdownImage } from '@/components/content/WorkspaceMarkdownImage'
import { ChatSource } from './ChatSources'
import { readWebCitationsForContent, type ProviderWebCitations } from '@shared/providers/providerWebCitations'
import type { WebSource } from '@shared/runtime/readback/webSources'
import { rehypeProviderWebCitations } from '@/features/chat/attachments/webCitationMarkdown'
import { ChatFileReferenceLink } from './ChatFileReference'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import {
  decodeFileReference,
  parseMarkdownFileReference,
  rehypeChatFileReferences,
  type MarkdownFileContext,
} from '@/features/chat/activity/chatRichContent'
import './ChatRichMarkdown.css'

const FileContext = createContext<MarkdownFileContext | null>(null)
const CitationContext = createContext<readonly { source: WebSource; number: number }[]>([])
const ChatPluginCard = lazy(() => import('@/frontends/default/plugins/ChatPluginCard').then((module) => ({ default: module.ChatPluginCard })))

type ExtendedMarkdownComponents = Components & {
  'plugin-card'?: (props: { node?: { properties?: Record<string, unknown> }; 'data-catalog-id'?: string }) => ReactNode
}

function ChatCodeBlock({ language, text, highlighted }: MarkdownCodeBlockProps) {
  const sessionId = useWorkbenchStore((state) => state.currentSessionId)
  const addToast = useWorkbenchStore((state) => state.addToast)
  const { t } = useI18n()
  const fileContext = useContext(FileContext)
  if (/^(diff|patch)$/iu.test(language) && text.trim()) return <MarkdownDiffBlock raw={text} fileContext={fileContext} />
  return <TerminalCommandBoundary text={text} language={language} sessionId={sessionId ?? undefined} allowed={!fileContext}>{({ runButton, runResult }) => <CodeBlock language={language} text={text} highlighted={highlighted} preferenceScope={sessionId ?? undefined} runButton={runButton} runResult={runResult} onCopyResult={(result) => { if (!result.ok) addToast({ type: 'error', message: t('content.code.copyFailed') }) }} />}</TerminalCommandBoundary>
}

const MARKDOWN_COMPONENTS: ExtendedMarkdownComponents = {
  'plugin-card'({ node, 'data-catalog-id': attrCatalogId }) {
    const fileContext = useContext(FileContext)
    if (fileContext) return null
    const raw = node?.properties?.dataCatalogId ?? attrCatalogId
    const catalogId = typeof raw === 'string' ? raw.trim() : ''
    if (!catalogId) return null
    return <Suspense fallback={null}><ChatPluginCard catalogId={catalogId} /></Suspense>
  },
  table({ node: _node, children, ...props }) { return <div className="hbs-markdown-table"><table {...props} className="message__table">{children}</table></div> },
  span({ node, children, ...props }) {
    const sources = useContext(CitationContext)
    const index = node?.properties.dataHbsSourceCitation
    const citation = typeof index === 'string' && /^\d+$/u.test(index) ? sources[Number(index)] : undefined
    return citation ? <sup className="chat-citation"><ChatSource source={citation.source} form="citation" citationNumber={citation.number} /></sup> : <span {...props}>{children}</span>
  },
  img({ alt, src, width, height, title }) {
    const fileContext = useContext(FileContext)
    const label = typeof alt === 'string' && alt.trim() ? alt.trim() : 'Image'
    const safeSource = resolveSafeMarkdownImageSource(src)
    if (safeSource) {
      return <img className="message__markdown-image" src={safeSource} alt={label} width={width} height={height} title={title} loading="lazy" />
    }
    const reference = fileContext && typeof src === 'string' ? parseMarkdownFileReference(src, label, fileContext) : null
    if (fileContext && reference) return <WorkspaceMarkdownImage workspacePath={fileContext.workspacePath} relativePath={reference.path} context={fileContext.operationContext} alt={label} width={width} height={height} title={title} />
    return (
      <span
        className="message__blocked-image"
        role="img"
        aria-label={label}
        data-hbs-tooltip="This image source is blocked by the local media and network policy."
      >
        <ImageOff size={14} aria-hidden="true" />
        <span>{label}</span>
      </span>
    )
  },
  code({ className, children, ...props }) {
    const isBlock = className?.includes('hljs') || className?.includes('language-')
    if (isBlock) {
      return (
        <code className={`${className ?? ''} message__code-highlighted`} {...props}>
          {children}
        </code>
      )
    }
    return (
      <code className="message__inline-code" {...props}>
        {children}
      </code>
    )
  },
  a({ href, children, node, ...props }) {
    const uiText = usePrototypeText()
    const fileContext = useContext(FileContext)
    const ref = decodeFileReference(node?.properties?.dataHbsRef) ?? (typeof node?.properties?.href === 'string'
      ? parseMarkdownFileReference(node.properties.href, markdownNodeText(children), fileContext ?? undefined)
      : null)
    if (ref) {
      const isCodeVariant = node?.properties?.className?.includes('hbs-fileref-code')
      const link = <ChatFileReferenceLink reference={ref} {...(isCodeVariant ? { variant: 'code' as const } : {})} />
      return props.id ? <span id={props.id} tabIndex={props.tabIndex}>{link}</span> : link
    }
    if (fileContext && href && !href.startsWith('#') && !/^https?:\/\//iu.test(href) && !/^mailto:/iu.test(href)) return <span className="message__link" data-hbs-tooltip={uiText('此链接不在当前文件的工作区中。')}>{children}</span>
    return (
      <a {...props} href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer" className="message__link">
        {children}
      </a>
    )
  },
}

/** Scene-specific file links, citations and tool actions over the common Markdown renderer. */
export const ChatRichMarkdown = memo(function ChatRichMarkdown({
  text,
  highlightCode = true,
  fileContext,
  citations,
}: {
  text: string
  highlightCode?: boolean
  fileContext?: MarkdownFileContext
  citations?: ProviderWebCitations
}) {
  const admittedCitations = useMemo(() => readWebCitationsForContent(citations, text), [citations, text])
  const sources = useMemo(() => {
    const numbers = new Map<string, number>()
    return (admittedCitations?.citations ?? []).map((citation) => {
      if (!numbers.has(citation.source.id)) numbers.set(citation.source.id, numbers.size + 1)
      return { source: citation.source, number: numbers.get(citation.source.id)! }
    })
  }, [admittedCitations])
  const rehypePlugins = useMemo(() => [
    ...(admittedCitations?.citations.length ? [[rehypeProviderWebCitations, { text, citations: admittedCitations }]] : []),
    [rehypeChatFileReferences, { fileContext }],
  ] as React.ComponentProps<typeof MarkdownContent>['rehypePlugins'], [admittedCitations, text, fileContext])
  return (
    <FileContext.Provider value={fileContext ?? null}>
    <CitationContext.Provider value={sources}>
    <MarkdownContent
      text={text}
      filePreview={Boolean(fileContext)}
      highlightCode={highlightCode}
      codeBlock={ChatCodeBlock}
      rehypePlugins={rehypePlugins}
      components={MARKDOWN_COMPONENTS}
      urlTransform={(url, key) => key === 'src' ? resolveSafeMarkdownImageSource(url) ?? (fileContext && parseMarkdownFileReference(url, undefined, fileContext) ? url : '') : defaultUrlTransform(url)}
    />
    </CitationContext.Provider>
    </FileContext.Provider>
  )
})

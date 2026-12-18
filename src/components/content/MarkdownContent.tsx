// SPDX-License-Identifier: MPL-2.0
import { Activity, Children, createContext, createElement, isValidElement, memo, useContext, useId, useMemo, useRef, type ComponentType, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkFrontmatter from 'remark-frontmatter'
import { markdownRemarkPlugins } from '@/features/content/markdownParser'
import { createStreamingMarkdownSectioner } from '@/features/content/streamingMarkdownSections'
import { useMarkdownParse } from '@/features/content/useMarkdownParse'
import type { Root } from 'mdast'
import type { Processor } from 'unified'
import type { Root as HtmlRoot } from 'hast'
import { rehypeMarkdownSection, rehypeMarkdownSections, type MarkdownSectionCache } from '@/features/content/markdownSections'
import { rehypeMarkdownAnchors, rehypeMarkdownMathSource } from '@/features/content/markdownPresentation'
import { rehypeMarkdownHtml } from '@/features/content/markdownHtml'
import { remarkFileFrontmatter } from '@/features/content/markdownFrontmatter'
import { CopyButton } from '@/components/ui/CopyButton'
import { useI18n } from '@/i18n/I18nProvider'
import { ChartBlock } from './ChartBlock'
import { MermaidBlock } from './MermaidBlock'
import 'katex/dist/katex.min.css'
import './MarkdownContent.css'
import { MessagePresentationScope, useMessagePresentationSlot, useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { highlightCodeText, rehypeDeferredCodeHighlight, rehypeSharedCodeHighlight } from './codeHighlight'

export interface MarkdownCodeBlockProps { text: string; language: string; highlighted: ReactNode; highlight?: typeof highlightCodeText }
export function markdownNodeText(node: ReactNode): string {
  return Children.toArray(node).map(child => typeof child === 'string' || typeof child === 'number' ? String(child) : isValidElement<{ children?: ReactNode }>(child) ? markdownNodeText(child.props.children) : '').join('')
}
function useParsedSyntax(this: Processor, tree: Root) { this.parser = () => structuredClone(tree) }
type HistoricalSyntax = { source: string; tree: Root }

function reuseMessageSyntax(this: Processor, slot: { current?: HistoricalSyntax }) {
  const parse = this.parser!
  this.parser = (source, file) => {
    const cached = slot.current
    if (cached?.source === source) return structuredClone(cached.tree)
    const tree = parse(source, file) as Root
    // Later Markdown transforms own and may mutate their input.
    slot.current = { source, tree: structuredClone(tree) }
    return tree
  }
}
const SectionScene = createContext<{ components: Components; urlTransform: Options['urlTransform'] }>({ components: {}, urlTransform: undefined })
const MarkdownSection = memo(function MarkdownSection({ tree }: { tree: HtmlRoot }) {
  const { components, urlTransform } = useContext(SectionScene)
  const plugins = useMemo<NonNullable<Options['rehypePlugins']>>(() => [[rehypeMarkdownSection, tree]], [tree])
  return <ReactMarkdown rehypePlugins={plugins} components={components} urlTransform={urlTransform}>{''}</ReactMarkdown>
})
function PlainCode({ text, language, highlighted, highlight }: MarkdownCodeBlockProps) { return <pre><code className={language ? `language-${language}` : undefined}>{highlight ? highlight(text, language) : highlighted}</code></pre> }
const MarkdownTable: NonNullable<Components['table']> = ({ node: _node, children, ...props }) => <div className="hbs-markdown-table"><table {...props}>{children}</table></div>
const MarkdownAlert: NonNullable<Components['aside']> = ({ node, children, ...props }) => {
  const { t } = useI18n()
  if (typeof node?.properties.dataAlert !== 'string') return <aside {...props}>{children}</aside>
  const kind = String(node?.properties.dataAlert ?? 'note')
  const labels = { note: 'content.markdown.note', tip: 'content.markdown.tip', important: 'content.markdown.important', warning: 'content.markdown.warning', caution: 'content.markdown.caution' } as const
  return <aside {...props}><div className="hbs-markdown-alert-title">{t(labels[kind as keyof typeof labels] ?? labels.note)}</div>{children}</aside>
}
const MarkdownDetails: NonNullable<Components['details']> = ({ node, children, open: initialOpen, ...props }) => {
  const [open, setOpen] = useMessagePresentationState(`details:${node?.position?.start.offset ?? props.id ?? ''}`, Boolean(initialOpen))
  return <details {...props} open={open} onToggle={event => setOpen(event.currentTarget.open)}>{children}</details>
}

/** One syntax/presentation owner; scenes supply links, images and code-block interactions. */
interface MarkdownContentProps {
  text: string; components?: Components; codeBlock?: ComponentType<MarkdownCodeBlockProps>; rehypePlugins?: Options['rehypePlugins']; highlightCode?: boolean; deferCodeHighlight?: boolean; urlTransform?: Options['urlTransform']; filePreview?: boolean; onRevealAnchor?: () => void; cacheSyntax?: boolean
  /** Plugins consuming absolute document offsets must receive the entire source. */
  documentOffsets?: boolean
}

export const MarkdownContent = memo(function MarkdownContent(props: MarkdownContentProps) {
  const canSplit = props.cacheSyntax !== undefined && !props.filePreview && !props.documentOffsets
  const split = useMemo(createStreamingMarkdownSectioner, [])
  const localLayout = useRef(false)
  // Retain section scopes on completion and when a chat row re-enters the
  // reading window. Cold historical messages still use the document parser.
  const layout = useMessagePresentationSlot<boolean>('streaming-sections', canSplit) ?? localLayout
  const sections = useMemo(() => {
    if (!canSplit || (props.cacheSyntax !== false && !layout.current)) return null
    const parts = split(props.text)
    layout.current = parts !== null
    return parts
  }, [canSplit, props.cacheSyntax, props.text, split, layout])
  if (!sections) return <MarkdownDocument {...props} />
  return <>{sections.map((text, index) => <MessagePresentationScope key={index} name={`markdown-section:${index}`}><MarkdownDocument {...props} text={text} /></MessagePresentationScope>)}</>
})

const MarkdownDocument = memo(function MarkdownDocument({ text, components: scene, codeBlock: Code = PlainCode, rehypePlugins, highlightCode = true, deferCodeHighlight = false, urlTransform, filePreview = false, onRevealAnchor, cacheSyntax }: MarkdownContentProps) {
  const { t } = useI18n()
  const id = useId().replace(/[^a-zA-Z0-9_-]/gu, '')
  const element = useRef<HTMLDivElement>(null)
  const sectionCacheRef = useRef<MarkdownSectionCache>({ roots: [] })
  const parsed = useMarkdownParse(text, filePreview, cacheSyntax === false && !filePreview)
  const syntaxSlot = useMessagePresentationSlot<HistoricalSyntax>('markdown-syntax', cacheSyntax === true && !filePreview && !parsed.pending && !parsed.tree)
  const remarkPlugins = useMemo<NonNullable<Options['remarkPlugins']>>(() => [
    ...markdownRemarkPlugins,
    ...(filePreview ? [[remarkFrontmatter, ['yaml', 'toml']], [remarkFileFrontmatter, { label: t('content.markdown.metadata') }]] as NonNullable<Options['remarkPlugins']> : []),
    ...(parsed.tree ? [[useParsedSyntax, parsed.tree]] as NonNullable<Options['remarkPlugins']>
      : syntaxSlot ? [[reuseMessageSyntax, syntaxSlot]] as NonNullable<Options['remarkPlugins']> : []),
  ], [filePreview, t, parsed.tree, syntaxSlot])
  const plugins = useMemo<NonNullable<Options['rehypePlugins']>>(() => [
    rehypeMarkdownHtml, ...(rehypePlugins ?? []), rehypeMarkdownMathSource, [rehypeKatex, { strict: 'ignore', trust: false }],
    ...(highlightCode ? [deferCodeHighlight ? rehypeDeferredCodeHighlight : rehypeSharedCodeHighlight] : []),
    [rehypeMarkdownAnchors, { prefix: `md-${id}` }],
    [rehypeMarkdownSections, { cache: sectionCacheRef.current }],
  ], [rehypePlugins, highlightCode, deferCodeHighlight, id])
  const components = useMemo<Components>(() => ({
    ...scene,
    span({ node, children, ...props }) {
      const source = node?.properties.dataMathSource
      if (typeof source === 'string' && node?.properties.dataMathDisplay === true) return <span {...props}><span className="hbs-math-scroll">{children}</span><CopyButton text={source.trimEnd()} /></span>
      const Span = scene?.span
      if (typeof Span === 'string') return createElement(Span, props, children)
      return Span ? <Span node={node} {...props}>{children}</Span> : <span {...props}>{children}</span>
    },
    pre({ children, node, ...props }) {
      if (props.className === 'hbs-math-pending') return <pre {...props}>{children}</pre>
      const nodes = Children.toArray(children)
      const child = nodes.length === 1 && isValidElement<{ children?: ReactNode; className?: string; node?: { tagName: string } }>(nodes[0]) ? nodes[0] : undefined
      const code = child && (child.type === 'code' || child.props.node?.tagName === 'code') ? child : undefined
      const language = code?.props.className?.match(/language-([^\s]+)/u)?.[1] ?? ''
      const highlighted = code ? code.props.children : children
      const source = markdownNodeText(highlighted)
      const kind = language.toLowerCase()
      return <MessagePresentationScope name={`code:${node?.position?.start.offset ?? ''}`}>{
        kind === 'mermaid' ? <MermaidBlock text={source} />
          : kind === 'chart' ? <ChartBlock text={source} />
            : <Code text={source} language={language} highlighted={highlighted} highlight={node?.data?.hbsDeferredCodeHighlight === true ? highlightCodeText : undefined} />
      }</MessagePresentationScope>
    },
    table: scene?.table ?? MarkdownTable,
    div({ node, children, ...props }) {
      const section = node?.data?.hbsMarkdownSection
      if (section) return <MarkdownSection tree={section} />
      const source = node?.properties.dataMathSource
      return typeof source === 'string' ? <div {...props}><div className="hbs-math-scroll">{children}</div><CopyButton text={source.trimEnd()} /></div> : <div {...props}>{children}</div>
    },
    aside: MarkdownAlert,
    details: MarkdownDetails,
  }), [scene, Code, highlightCode, deferCodeHighlight])
  const sectionScene = useMemo(() => ({ components, urlTransform }), [components, urlTransform])
  const formatted = useRef<{ text: string; filePreview: boolean; node: ReactNode } | null>(null)
  if (!parsed.pending) formatted.current = { text, filePreview, node: <SectionScene.Provider value={sectionScene}><ReactMarkdown remarkPlugins={remarkPlugins} remarkRehypeOptions={{ footnoteLabel: t('content.markdown.footnotes'), footnoteBackLabel: t('content.markdown.footnoteBack') }} rehypePlugins={plugins} components={components} urlTransform={urlTransform}>{text}</ReactMarkdown></SectionScene.Provider> }
  // A streamed suffix remains readable while the existing formatted prefix and
  // its interaction state stay visible. Replacements show only the new source.
  const appending = parsed.pending && formatted.current?.filePreview === filePreview && text.startsWith(formatted.current.text)
  const pendingText = appending ? text.slice(formatted.current!.text.length) : text
  return <div ref={element} className="hbs-markdown-content" onClickCapture={event => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
    if (!link) return
    let target: HTMLElement | null
    try { target = document.getElementById(decodeURIComponent(link.hash.slice(1))) } catch { return }
    if (target && element.current?.contains(target)) {
      event.preventDefault(); event.stopPropagation()
      if (onRevealAnchor) flushSync(onRevealAnchor)
      for (let parent = target.parentElement; parent && parent !== element.current; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true
      }
      target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      target.focus({ preventScroll: true })
    }
  }} aria-busy={parsed.pending || undefined}><Activity mode={parsed.pending && !appending ? 'hidden' : 'visible'}>{formatted.current?.node}</Activity>{parsed.pending && <div data-markdown-pending style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{pendingText}</div>}</div>
})

// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import type { Element, Root, RootContent } from 'hast'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { ArrowDown, ArrowUp, Check, Code2, GripVertical, Info, Plus, X } from 'lucide-react'
import { CodeBlock } from '@/components/content/CodeBlock'
import { MarkdownContent, type MarkdownCodeBlockProps } from '@/components/content/MarkdownContent'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import type { AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import { isHongbaoshuProductLinkCandidate } from '@shared/links/codec'
import { getMarkdownDocumentEditBlocks, moveMarkdownDocumentBlock, replaceMarkdownDocumentBlock, type MarkdownDocumentEditBlock } from './prototypeDocumentModel'
import '@/frontends/default/content/PrototypeMarkdown.css'
import './ConfigurationMarkdownDocument.css'

export interface ConfigurationMarkdownDocumentProps {
  markdown: string
  readOnly: boolean
  onMarkdownChange: (markdown: string) => void
  documentKey: string
  source?: AssetDocumentSource
  resourceDependency?: boolean
}

interface EditingBlock extends MarkdownDocumentEditBlock {
  original: string
  snapshot: string
  source: boolean
  insertAfter?: number
  beforeInsert?: string
}
interface DocumentEditingContext {
  readOnly: boolean
  markdown: string
  source?: AssetDocumentSource
  editing: EditingBlock | null
  begin: (block: MarkdownDocumentEditBlock, source?: boolean) => void
  change: (value: string) => void
  finish: (cancel?: boolean) => void
  insert: (after?: MarkdownDocumentEditBlock) => void
  move: (block: MarkdownDocumentEditBlock, direction: -1 | 1) => void
  drag: (start: number | null) => void
  drop: (target: number) => void
}
const EditingContext = createContext<DocumentEditingContext | null>(null)
const blockLabels: Partial<Record<MarkdownDocumentEditBlock['kind'], string>> = {
  paragraph: '段落', heading: '标题', blockquote: '引用', list: '列表', code: '代码块', table: '表格',
}

/** Wrap rendered blocks after full-document reference resolution; never parse fragments separately. */
function rehypeEditableDocumentBlocks({ blocks }: { blocks: MarkdownDocumentEditBlock[] }) {
  return (tree: Root) => {
    const children: RootContent[] = []
    for (const node of tree.children) {
      const offset = node.position?.start.offset
      const block = offset === undefined ? undefined : blocks.find(part => offset >= part.start && offset < part.end)
      if (!block || node.type !== 'element') { children.push(node); continue }
      const previous = children.at(-1)
      if (previous?.type === 'element' && previous.properties.dataConfigurationBlockStart === block.start) previous.children.push(node)
      else children.push({
        type: 'element', tagName: 'section', children: [node], properties: {
          dataConfigurationBlockStart: block.start,
          dataConfigurationBlockEnd: block.end,
          dataConfigurationBlockKind: block.kind,
        },
      } satisfies Element)
    }
    tree.children = children
  }
}

function SourceEditor() {
  const context = useContext(EditingContext)!
  const text = usePrototypeText()
  const editing = context.editing!
  const label = editing.source ? 'Markdown 源码' : editing.kind === 'code' ? '代码块源码' : `${blockLabels[editing.kind] ?? '正文'}块`
  const value = context.markdown.slice(editing.start, editing.end)
  const prefix = !editing.source && editing.kind === 'heading' ? value.match(/^#{1,6}[\t ]+/u)?.[0] ?? '' : ''
  return <div className="configuration-markdown-document__editing" data-source={editing.source} data-kind={editing.kind} data-level={prefix.trim().length || undefined}
    onBlur={event => { if (!editing.source && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) context.finish() }}>
    <textarea autoFocus aria-label={text(label)} spellCheck={false}
      placeholder={text('开始输入…')}
      value={value.slice(prefix.length)}
      onChange={event => context.change(prefix + event.currentTarget.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); context.finish(true) }
        else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); context.finish() }
      }} />
    <div className="configuration-markdown-document__edit-actions">
      <button type="button" aria-label={text('完成编辑')} data-hbs-tooltip={text('完成编辑')} onClick={() => context.finish()}><Check size={15} aria-hidden="true" /></button>
      <button type="button" aria-label={text('取消编辑')} data-hbs-tooltip={text('取消编辑')} onClick={() => context.finish(true)}><X size={15} aria-hidden="true" /></button>
    </div>
  </div>
}

const EditableSection: NonNullable<Components['section']> = ({ node, children, ...props }) => {
  const context = useContext(EditingContext)!
  const text = usePrototypeText()
  const [menu, setMenu] = useState(false)
  const menuRoot = useRef<HTMLDivElement>(null)
  useEffect(() => { if (menu) menuRoot.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [menu])
  const start = node?.properties.dataConfigurationBlockStart
  const end = node?.properties.dataConfigurationBlockEnd
  const kind = node?.properties.dataConfigurationBlockKind as MarkdownDocumentEditBlock['kind'] | undefined
  if (typeof start !== 'number' || typeof end !== 'number' || !kind) return <section {...props}>{children}</section>
  const label = text(`编辑${blockLabels[kind] ?? '正文'}`)
  const block = { start, end, kind }
  const editing = context.editing && !context.editing.source && context.editing.insertAfter === undefined && context.editing.start === start
  const begin = () => { if (!context.readOnly && !context.editing) context.begin(block) }
  return <section className="configuration-markdown-document__block" data-block-start={start} data-editing={Boolean(editing)}
    onDragOver={event => { if (event.dataTransfer.types.includes('application/x-hbs-document-block')) event.preventDefault() }}
    onDrop={event => { if (event.dataTransfer.types.includes('application/x-hbs-document-block')) { event.preventDefault(); context.drop(start) } }}>
    {!context.readOnly && <div className="configuration-markdown-document__handle" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false) }}>
      <button type="button" aria-label={text('添加段落')} data-hbs-tooltip={text('添加段落')} disabled={Boolean(context.editing)} onClick={() => context.insert(block)}><Plus size={14} aria-hidden="true" /></button>
      <button type="button" aria-label={text('块操作')} data-hbs-tooltip={text('块操作')} aria-expanded={menu} aria-haspopup="menu" disabled={Boolean(context.editing)}
        draggable={!context.editing} onDragStart={event => { context.drag(start); event.dataTransfer.setData('application/x-hbs-document-block', ''); event.dataTransfer.effectAllowed = 'move'; setMenu(false) }} onDragEnd={() => context.drag(null)}
        onClick={() => setMenu(!menu)}><GripVertical size={15} aria-hidden="true" /></button>
      {menu && <div ref={menuRoot} className="configuration-markdown-document__block-menu" role="menu" onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(false); (event.currentTarget.previousElementSibling as HTMLButtonElement)?.focus() }
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? (index + 1) % items.length : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined
        if (next !== undefined) { event.preventDefault(); items[next]?.focus() }
      }}>
        <button type="button" role="menuitem" onClick={() => { setMenu(false); begin() }}>{label}</button>
        <button type="button" role="menuitem" onClick={() => { setMenu(false); context.move(block, -1) }}><ArrowUp size={14} aria-hidden="true" />{text('上移')}</button>
        <button type="button" role="menuitem" onClick={() => { setMenu(false); context.move(block, 1) }}><ArrowDown size={14} aria-hidden="true" />{text('下移')}</button>
      </div>}
    </div>}
    {editing ? <SourceEditor /> : <>
      <div className="configuration-markdown-document__block-body" tabIndex={context.readOnly ? undefined : 0} aria-label={context.readOnly ? undefined : label}
        onClick={event => {
          if ((event.target as HTMLElement).closest('a,button,input,summary') || window.getSelection()?.toString()) return
          begin()
        }} onKeyDown={event => {
          if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
          if (event.key === 'Enter') { event.preventDefault(); begin() }
          if ((event.ctrlKey || event.metaKey) && ['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); context.move(block, event.key === 'ArrowUp' ? -1 : 1) }
        }}>{children}</div>
    </>}
    {context.editing?.insertAfter === start && <SourceEditor />}
  </section>
}

function DocumentCodeBlock({ text, language, highlighted, highlight }: MarkdownCodeBlockProps) {
  return <CodeBlock text={text} language={language} highlighted={highlight ? highlight(text, language) : highlighted} />
}

const DocumentLink: NonNullable<Components['a']> = ({ node: _node, href = '', children, ...props }) => {
  const text = usePrototypeText()
  const source = useContext(EditingContext)?.source
  const externalProtocol = /^(?:mailto|tel):/iu.test(href)
  return <a {...props} href={href} target={externalProtocol ? '_blank' : props.target} rel={externalProtocol ? 'noopener noreferrer' : props.rel} onClick={event => {
    if (href.startsWith('#') || /^(?:mailto|tel):/iu.test(href)) return
    event.preventDefault()
    const opening = isHongbaoshuProductLinkCandidate(href) ? window.workbench.openProductAddress(href)
      : /^https?:/iu.test(href) ? openPreferredBrowserLink({ url: href })
        : source ? window.workbench.openAssetDocumentLink({ source, href }) : Promise.reject(new Error(text('无法确定链接的来源目录。')))
    void opening.catch(failure => useWorkbenchStore.getState().addToast({ type: 'error', message: failure instanceof Error ? failure.message : String(failure) }))
  }}>{children}</a>
}
function isRelativeResourceHref(href: string) {
  return Boolean(href.trim()) && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(href)
}
const DocumentImage: NonNullable<Components['img']> = ({ src, alt = '', width, height, title }) => {
  const text = usePrototypeText()
  const source = useContext(EditingContext)?.source
  const safe = resolveSafeMarkdownImageSource(src)
  const href = typeof src === 'string' ? src : ''
  const relative = isRelativeResourceHref(href)
  const key = JSON.stringify([source, href])
  const [result, setResult] = useState<{ key: string; src?: string; error?: string }>()
  const unavailable = text('图片无法显示。')
  useEffect(() => {
    let active = true
    if (safe || !relative || !source) return
    void window.workbench.readAssetDocumentResource({ source, href }).then(resource => {
      if (!active) return
      setResult(resource.mimeType.startsWith('image/')
        ? { key, src: `data:${resource.mimeType};base64,${resource.previewContentBase64}` }
        : { key, error: unavailable })
    }).catch(failure => {
      if (active) setResult({ key, error: failure instanceof Error ? failure.message : String(failure) })
    })
    return () => { active = false }
  }, [source, href, key, safe, relative, unavailable])
  const current = result?.key === key ? result : undefined
  const imageSource = current?.error ? undefined : safe ?? current?.src
  if (imageSource) return <img src={imageSource} alt={alt} width={width} height={height} title={title} loading="lazy"
    onError={() => setResult({ key, error: unavailable })} />
  const error = current?.error ?? (!relative ? text('此图片来源不在当前允许的媒体范围内。') : !source ? text('无法确定图片的来源目录。') : undefined)
  return <span className="configuration-markdown-document__image-status" role="img" aria-label={alt} aria-busy={!error || undefined}>
    {alt && <span>{alt}</span>}<span className="configuration-markdown-document__image-reason">{error ?? text('正在读取图片…')}</span>
  </span>
}
const documentComponents: Components = { section: EditableSection, a: DocumentLink, img: DocumentImage }

function MarkdownDocumentBody({ markdown, readOnly, onMarkdownChange, source, resourceDependency }: ConfigurationMarkdownDocumentProps) {
  const text = usePrototypeText()
  const [editing, setEditing] = useState<EditingBlock | null>(() => !readOnly && !markdown.trim() ? { start: 0, end: markdown.length, kind: 'paragraph', original: markdown, snapshot: markdown, source: false } : null)
  const root = useRef<HTMLDivElement>(null)
  const previousControl = useRef<HTMLElement | null>(null)
  const draggedStart = useRef<number | null>(null)
  const focusFrame = useRef<number | null>(null)
  const cancelFocusRestore = () => { if (focusFrame.current !== null) window.cancelAnimationFrame(focusFrame.current); focusFrame.current = null }
  useEffect(() => () => { if (focusFrame.current !== null) window.cancelAnimationFrame(focusFrame.current) }, [])
  // Keep the surrounding document stable while typing; the owner always receives the current raw source.
  const preview = editing?.snapshot ?? markdown
  const blocks = useMemo(() => readOnly ? [] : getMarkdownDocumentEditBlocks(preview), [preview, readOnly])
  const plugins = useMemo<NonNullable<ComponentProps<typeof MarkdownContent>['rehypePlugins']>>(() => readOnly ? [] : [[rehypeEditableDocumentBlocks, { blocks }]], [blocks, readOnly])
  const begin = (block: MarkdownDocumentEditBlock, source = false) => {
    if (readOnly) return
    cancelFocusRestore()
    previousControl.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setEditing({ ...block, source, original: markdown.slice(block.start, block.end), snapshot: markdown })
  }
  const finish = (cancel = false) => {
    if (!editing) return
    if (cancel && !readOnly) {
      const original = editing.beforeInsert ?? markdown.slice(0, editing.start) + editing.original + markdown.slice(editing.end)
      if (original !== markdown) onMarkdownChange(original)
    }
    setEditing(null)
    cancelFocusRestore()
    focusFrame.current = window.requestAnimationFrame(() => {
      focusFrame.current = null
      const control = previousControl.current
      if (control?.isConnected) control.focus({ preventScroll: true })
      else (root.current?.querySelector<HTMLElement>(`[data-block-start="${editing.start}"] .configuration-markdown-document__block-body`)
        ?? root.current?.querySelector<HTMLButtonElement>('button'))?.focus({ preventScroll: true })
    })
  }
  const context: DocumentEditingContext = {
    readOnly, markdown, source, editing, begin, finish,
    insert: after => {
      if (readOnly || editing) return
      cancelFocusRestore()
      const at = after?.end ?? markdown.length
      const ending = markdown.match(/\r\n|\r|\n/u)?.[0] ?? '\n'
      const prefix = at ? ending.repeat(2) : ''
      const next = markdown.slice(0, at) + prefix + ending.repeat(2) + markdown.slice(at)
      onMarkdownChange(next)
      setEditing({ start: at + prefix.length, end: at + prefix.length, kind: 'paragraph', source: false, original: '', snapshot: markdown, insertAfter: after?.start ?? -1, beforeInsert: markdown })
    },
    move: (block, direction) => {
      if (readOnly || editing) return
      const index = blocks.findIndex(part => part.start === block.start)
      const other = blocks[index + direction]
      if (!other) return
      onMarkdownChange(moveMarkdownDocumentBlock(markdown, block.start, other.start))
    },
    drag: start => { draggedStart.current = start },
    drop: target => {
      if (!readOnly && !editing && draggedStart.current !== null) onMarkdownChange(moveMarkdownDocumentBlock(markdown, draggedStart.current, target))
      draggedStart.current = null
    },
    change: value => {
      if (!editing || readOnly) return
      const next = replaceMarkdownDocumentBlock(markdown, editing, value)
      if (next === markdown) return
      setEditing({ ...editing, end: editing.end + next.length - markdown.length })
      onMarkdownChange(next)
    },
  }
  return <EditingContext.Provider value={context}><div ref={root} className="configuration-markdown-document prototype-markdown" data-readonly={readOnly}>
    {(!readOnly || resourceDependency) && <div className="configuration-markdown-document__tools">
      {resourceDependency && <button type="button" aria-label={text('图片和文件链接继续引用原资产的资源。')} data-hbs-tooltip={text('图片和文件链接继续引用原资产的资源。')}><Info size={15} aria-hidden="true" /></button>}
      {!readOnly && <button type="button" aria-label={text('编辑源码')} data-hbs-tooltip={text('编辑源码')} onClick={() => begin({ start: 0, end: markdown.length, kind: 'paragraph' }, true)}><Code2 size={16} aria-hidden="true" /></button>}
    </div>}
    {editing && (editing.source || !preview.trim()) && <SourceEditor />}
    <div hidden={Boolean(editing?.source)}>
      <MarkdownContent text={preview} components={documentComponents} codeBlock={DocumentCodeBlock} rehypePlugins={plugins}
        urlTransform={(url, key) => key === 'src' ? resolveSafeMarkdownImageSource(url) ?? (isRelativeResourceHref(url) ? url : '')
          : isHongbaoshuProductLinkCandidate(url) || /^(?:mailto|tel):/iu.test(url) ? url : defaultUrlTransform(url)} />
      {editing?.insertAfter === -1 && preview.trim() && <SourceEditor />}
      {!readOnly && !editing && <button type="button" className="configuration-markdown-document__empty" aria-label={text('添加段落')} onClick={() => preview.trim() ? context.insert() : begin(blocks[0])}>{preview.trim() ? <Plus size={16} aria-hidden="true" /> : text('开始输入…')}</button>}
    </div>
  </div></EditingContext.Provider>
}

/** Asset owners retain the canonical source and save lifecycle; a document switch resets local edit state. */
export function ConfigurationMarkdownDocument(props: ConfigurationMarkdownDocumentProps): ReactNode {
  return <MarkdownDocumentBody key={`${props.documentKey}:${props.readOnly}`} {...props} />
}

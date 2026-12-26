// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { BlockNoteEditor } from '@blocknote/core'
import {
  composeBlockDocumentOutline,
  isBlockDocumentTitleOutlineItem,
  resolveActiveBlockDocumentOutlineId,
  scrollBlockDocumentOutlineItem,
  type BlockDocumentOutlineItem,
} from './blockDocumentOutline'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './MarkdownDocumentOutlineNavigator.css'

interface BlockDocumentOutlineNavigatorProps {
  title?: string
  items: BlockDocumentOutlineItem[]
  activeId?: string | null
  onSelect: (item: BlockDocumentOutlineItem) => void
  className?: string
}

export function BlockDocumentOutlineNavigator({
  items,
  title,
  activeId,
  onSelect,
  className,
}: BlockDocumentOutlineNavigatorProps) {
  const uiText = usePrototypeText()
  if (items.length === 0) {
    return null
  }

  return (
    <nav
      className={['markdown-document-outline', className].filter(Boolean).join(' ')}
      aria-label={title ?? uiText('章节缩略导航')}
    >
      <div className="markdown-document-outline__strip">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={activeId === item.id
              ? 'markdown-document-outline__segment markdown-document-outline__segment--active'
              : 'markdown-document-outline__segment'}
            aria-label={item.label}
            data-hbs-tooltip={item.label}
            onClick={() => onSelect(item)}
          />
        ))}
      </div>
      <div className="markdown-document-outline__panel">
        <div className="markdown-document-outline__title">
          <strong>{title ?? uiText('本页大纲')}</strong>
          <span>{uiText('只显示当前页标题')}</span>
        </div>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={activeId === item.id
              ? 'markdown-document-outline__item markdown-document-outline__item--active'
              : 'markdown-document-outline__item'}
            style={{ paddingLeft: `${12 + (item.level - 1) * 12}px` }}
            onClick={() => onSelect(item)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </nav>
  )
}

interface BlockDocumentEditorOutlineNavigatorProps {
  editor: BlockNoteEditor<any, any, any>
  documentRevision: number
  documentTitle?: string | null
  scrollRootRef?: RefObject<HTMLElement | null>
  className?: string
  maxItems?: number
}

export function BlockDocumentEditorOutlineNavigator({
  editor,
  documentRevision,
  documentTitle,
  scrollRootRef,
  className,
  maxItems = 18,
}: BlockDocumentEditorOutlineNavigatorProps) {
  const outline = useMemo(
    () => composeBlockDocumentOutline({
      blocks: editor.document as unknown[],
      documentTitle,
      maxItems,
    }),
    [documentRevision, documentTitle, editor, maxItems],
  )
  const [activeId, setActiveId] = useState<string | null>(outline[0]?.id ?? null)

  useEffect(() => {
    setActiveId((current) => (
      current && outline.some((item) => item.id === current)
        ? current
        : outline[0]?.id ?? null
    ))
  }, [outline])

  useEffect(() => {
    if (outline.length === 0) {
      return
    }

    const scroller = scrollRootRef?.current ?? null
    let frame = 0
    const syncActiveOutline = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const bodyOutline = outline.filter((item) => !isBlockDocumentTitleOutlineItem(item))
        const titleItem = outline.find(isBlockDocumentTitleOutlineItem) ?? null
        const bodyActiveId = resolveActiveBlockDocumentOutlineId({
          outline: bodyOutline,
          root: scroller ?? document,
          scroller,
        })
        setActiveId(
          scroller && scroller.scrollTop <= 8
            ? titleItem?.id ?? bodyActiveId ?? outline[0]?.id ?? null
            : bodyActiveId ?? titleItem?.id ?? outline[0]?.id ?? null,
        )
      })
    }

    syncActiveOutline()
    scroller?.addEventListener('scroll', syncActiveOutline, { passive: true })
    return () => {
      window.cancelAnimationFrame(frame)
      scroller?.removeEventListener('scroll', syncActiveOutline)
    }
  }, [outline, scrollRootRef])

  return (
    <BlockDocumentOutlineNavigator
      items={outline}
      activeId={activeId}
      className={className}
      onSelect={(item) => {
        setActiveId(item.id)
        if (isBlockDocumentTitleOutlineItem(item)) {
          scrollRootRef?.current?.scrollTo({ top: 0, behavior: 'smooth' })
          return
        }
        scrollBlockDocumentOutlineItem(item.id, scrollRootRef?.current ?? document)
      }}
    />
  )
}

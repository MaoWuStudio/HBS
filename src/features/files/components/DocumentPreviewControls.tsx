// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MoreHorizontal, X } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { OFFICE_LAYOUT_MESSAGES } from '@shared/i18n/catalogs/office-layout'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import './DocumentPreview.css'

export interface DocumentPreviewAction { label: string; click: () => void; disabled?: boolean }
export interface DocumentPreviewHandle { getActions(): DocumentPreviewAction[] }
export type DocumentZoom = 'auto' | 'width' | 'page' | number

/** Undefined hosts get one standalone file row; null waits for the existing file row. */
export function DocumentPreviewControls({ title, toolbarHost, children, getActions, headerActions }: {
  title: string; toolbarHost?: HTMLElement | null; children?: ReactNode
  getActions: () => DocumentPreviewAction[]; headerActions?: ReactNode
}) {
  const { locale } = useI18n()
  const copy = OFFICE_LAYOUT_MESSAGES[locale]
  const button = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  useNativeSurfaceOverlay(Boolean(position), () => menu.current ? [menu.current] : [])
  useEffect(() => {
    if (!position) return
    const close = (event: MouseEvent) => { if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setPosition(null) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setPosition(null); button.current?.focus() } }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape) }
  }, [position])
  const controls = <div className="document-preview-controls">
    {children}{headerActions}
    {toolbarHost === undefined ? <button ref={button} type="button" aria-label={copy.more} aria-haspopup="menu" aria-expanded={Boolean(position)} onClick={() => {
      const rect = button.current!.getBoundingClientRect()
      setPosition(position ? null : { left: Math.max(8, Math.min(rect.right - 220, innerWidth - 228)), top: rect.bottom + 4 })
    }}><MoreHorizontal size={15} /></button> : null}
    {position ? createPortal(<div ref={menu} className="document-preview-menu" role="menu" style={{ left: position.left, top: position.top, maxHeight: `calc(100vh - ${position.top + 8}px)` }}>
      {getActions().map((action, index) => <button key={index} type="button" role="menuitem" disabled={action.disabled} onClick={() => { setPosition(null); action.click() }}>{action.label}</button>)}
    </div>, document.body) : null}
  </div>
  if (toolbarHost !== undefined) return toolbarHost ? createPortal(controls, toolbarHost) : null
  return <div className="document-preview-header"><span className="document-preview-name" title={title}>{title.split(/[\\/]/u).at(-1)}</span>{controls}</div>
}

export function DocumentZoomControl({ value, onChange }: { value: DocumentZoom; onChange: (value: DocumentZoom) => void }) {
  const { locale } = useI18n(), copy = OFFICE_LAYOUT_MESSAGES[locale]
  const percentages = [...new Set([50, 75, 100, 125, 150, 200, 300, 400, ...(typeof value === 'number' ? [Math.round(value * 100)] : [])])].sort((a, b) => a - b)
  return <ThemedSelect data-preview-zoom aria-label={copy.zoom} value={typeof value === 'number' ? Math.round(value * 100) : value} onChange={event => onChange(event.target.value === 'auto' || event.target.value === 'width' || event.target.value === 'page' ? event.target.value : Number(event.target.value) / 100)}>
    <option value="auto">{copy.autoZoom}</option><option value="width">{copy.fitWidth}</option><option value="page">{copy.fitPage}</option>
    {percentages.map(percent => <option key={percent} value={percent}>{percent}%</option>)}
  </ThemedSelect>
}

export function DocumentPreviewInfo({ children, onClose, title }: { children: ReactNode; onClose: () => void; title?: string }) {
  const { locale } = useI18n(), copy = OFFICE_LAYOUT_MESSAGES[locale]
  return <div className="document-preview-info" role="dialog" aria-label={title ?? copy.info} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() } }}>
    <button type="button" autoFocus aria-label={copy.close} onClick={onClose}><X size={16} /></button>{children}
  </div>
}

export function DocumentZoomDialog({ value, onChange, onClose }: { value: DocumentZoom; onChange: (value: DocumentZoom) => void; onClose: () => void }) {
  const { locale } = useI18n(), copy = OFFICE_LAYOUT_MESSAGES[locale]
  return <DocumentPreviewInfo title={copy.zoom} onClose={onClose}><div className="document-preview-controls">
    <DocumentZoomControl value={value} onChange={onChange} />
    <label>{copy.customZoom} <input type="number" aria-label={copy.customZoom} value={typeof value === 'number' ? Math.round(value * 100) : ''} placeholder="100" onChange={event => { const number = Number(event.target.value); if (number > 0 && Number.isFinite(number)) onChange(number / 100) }} /> %</label>
  </div></DocumentPreviewInfo>
}

// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { projectSourceFavicon, type WebSource } from '@shared/runtime/readback/webSources'
import { bindChatReferenceTarget } from '@/features/chat/attachments/chatReferenceTargets'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import './ChatSources.css'

export function SiteIcon({ domain, favicon, size = 14 }: { domain: string; favicon?: string; size?: number }) {
  const [failedUrl, setFailedUrl] = useState<string | undefined>()
  const safeFavicon = projectSourceFavicon(favicon)
  const label = domain.replace(/^www\./iu, '')
  const color = [...label].reduce((hash, character) => ((hash * 31 + character.codePointAt(0)!) >>> 0), 0) % 6
  return <span className={`chat-site-icon chat-site-icon--${color}`} style={{ width: size, height: size, fontSize: Math.max(9, size - 4) }} aria-hidden="true">
    {safeFavicon && safeFavicon !== failedUrl ? <img src={safeFavicon} alt="" onError={() => setFailedUrl(safeFavicon)} /> : label.slice(0, 1).toUpperCase() || 'H'}
  </span>
}

function SourcePopover({ anchor, label, children, onClose, onPointerEnter, onPointerLeave, width = 280, closable = false }: {
  anchor: HTMLElement; label: string; children: ReactNode; onClose: () => void; onPointerEnter?: () => void; onPointerLeave?: () => void; width?: number; closable?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: 8, top: 8 })
  const { t } = useI18n()
  useNativeSurfaceOverlay(true)
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      const height = ref.current?.getBoundingClientRect().height ?? 0
      setPosition({ left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.min(width, window.innerWidth - 16) - 8)), top: Math.max(8, rect.bottom + height + 8 <= window.innerHeight ? rect.bottom + 8 : rect.top - height - 8) })
    }
    const closeOutside = (event: PointerEvent) => { if (event.target instanceof Node && !ref.current?.contains(event.target) && !anchor.contains(event.target)) onClose() }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { onClose(); if (event.target instanceof Node && ref.current?.contains(event.target)) anchor.focus() } }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    if (ref.current) observer?.observe(ref.current)
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onClose, true)
    return () => { observer?.disconnect(); document.removeEventListener('pointerdown', closeOutside); document.removeEventListener('keydown', escape); window.removeEventListener('resize', place); window.removeEventListener('scroll', onClose, true) }
  }, [anchor, onClose, width])
  useLayoutEffect(() => { if (closable) ref.current?.querySelector('button')?.focus() }, [closable])
  return createPortal(<div ref={ref} className="chat-source-popover" role="dialog" aria-label={label} style={{ ...position, width }} onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
    {closable ? <div className="chat-source-popover__header"><strong>{label}</strong><button type="button" aria-label={t('chat.sources.close')} onClick={() => { onClose(); anchor.focus() }}><X size={14} /></button></div> : null}
    <div className="chat-source-popover__body">{children}</div>
  </div>, document.body)
}

export function ChatSource({ source, form = 'chip', citationNumber, hover = true, onOpen }: { source: WebSource; form?: 'chip' | 'row' | 'citation'; citationNumber?: number; hover?: boolean; onOpen?: () => void }) {
  const { t } = useI18n()
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const close = useCallback(() => { clearTimeout(timer.current); setOpen(false) }, [])
  const hold = useCallback(() => clearTimeout(timer.current), [])
  const leave = useCallback(() => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(false), 100) }, [])
  useEffect(() => () => clearTimeout(timer.current), [])
  const show = () => { if (!hover || form === 'row') return; clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(true), 300) }
  return <>
    <button key={source.url} type="button" className={`chat-source chat-source--${form}`} disabled={!source.openable} data-hbs-cap="web-source"
      ref={(element) => { anchorRef.current = element; if (source.openable) bindChatReferenceTarget(element, { kind: 'web', url: source.url, title: source.title }) }}
      aria-label={source.openable ? source.title : `${source.title} · ${t('chat.sources.hiddenUrl')}`}
      onPointerEnter={show} onPointerLeave={leave} onFocus={show} onBlur={leave} onClick={() => { close(); onOpen?.() }}>
      {form === 'citation' ? citationNumber : <><SiteIcon domain={source.domain} favicon={source.favicon} size={form === 'row' ? 16 : 14} />
        {form === 'chip' ? <span>{source.domain}</span> : <span className="chat-source__copy"><strong>{source.title}</strong><small>{source.domain}</small>{source.snippet ? <span>{source.snippet}</span> : null}{!source.openable ? <small>{t('chat.sources.hiddenUrl')}</small> : null}</span>}</>}
    </button>
    {open && anchorRef.current ? <SourcePopover anchor={anchorRef.current} label={source.title} onClose={close} onPointerEnter={hold} onPointerLeave={leave}><ChatSource source={source} form="row" hover={false} onOpen={close} /></SourcePopover> : null}
  </>
}

export function SourceIconStack({ sources }: { sources: readonly WebSource[] }) {
  return <span className="chat-source-stack" aria-hidden="true">{sources.slice(0, 3).map((source) => <SiteIcon key={source.id} domain={source.domain} favicon={source.favicon} />)}</span>
}

export function ChatSourceRows({ sources, onOpen, requestedMaxResults, effectiveMaxResults }: {
  sources: readonly WebSource[]; onOpen?: () => void; requestedMaxResults?: number; effectiveMaxResults?: number
}) {
  const { t } = useI18n()
  return <div className="chat-source-rows">
    {effectiveMaxResults !== undefined ? <small className="chat-source-limits">{requestedMaxResults !== undefined && requestedMaxResults !== effectiveMaxResults
      ? t('chat.sources.adjustedLimit', { requested: requestedMaxResults, limit: effectiveMaxResults })
      : t('chat.sources.resultLimit', { limit: effectiveMaxResults })}</small> : null}
    {sources.map((source) => <ChatSource key={source.id} source={source} form="row" onOpen={onOpen} />)}
  </div>
}

export function ChatSourcesBar({ sources }: { sources: readonly WebSource[] }) {
  const { t } = useI18n()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => setAnchor(null), [])
  if (!sources.length) return null
  return <div className="chat-sources-bar" aria-label={t('chat.sources.label')}><span className="chat-sources-bar__label">{t('chat.sources.label')}</span>
    {sources.slice(0, 6).map((source) => <ChatSource key={source.id} source={source} />)}
    {sources.length > 6 ? <button type="button" className="chat-source chat-source--more" aria-label={t('chat.sources.more', { count: sources.length - 6 })} onClick={(event) => setAnchor(event.currentTarget)}>+{sources.length - 6}</button> : null}
    {anchor ? <SourcePopover anchor={anchor} label={t('chat.sources.label')} onClose={close} width={320} closable><ChatSourceRows sources={sources} onOpen={close} /></SourcePopover> : null}
  </div>
}

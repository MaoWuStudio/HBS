// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { projectSourceFavicon, type WebSource } from '@shared/runtime/readback/webSources'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { SourcesTemplate } from '../templates/SourcesTemplate'
import { usePrototypeUi } from '../shell/PrototypeUi'
import './PrototypeSources.css'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const PAL = ['var(--accent-soft)', 'var(--success-soft)', 'var(--warning-soft)', 'var(--danger-soft)', 'var(--selected)', 'var(--code-bg)']

/** The source DC icon/chip/row state; only supplied images enter the existing favicon projection. */
export function PrototypeSource({ source, form = 'chip', size = 14, sessionId, onOpen }: { source: WebSource; form?: 'icon' | 'chip' | 'row'; size?: number; sessionId?: string; onOpen?: () => void }) {
  const uiText = usePrototypeText()
  const [bad, setBad] = useState('')
  const { tip, notify } = usePrototypeUi()
  const domain = source.domain.replace(/^www\./u, '')
  const host = domain.split(':')[0]
  const publicHost = /\.[a-z]{2,}$/i.test(host) && !/\.local$/i.test(host) && !/^\d+(\.\d+){3}$/.test(host)
  const src = projectSourceFavicon(source.favicon) ?? ''
  const ok = Boolean(src) && bad !== src
  let hash = 0
  for (let i = 0; i < domain.length; i += 1) hash = (hash + domain.charCodeAt(i)) % 997
  const fire = () => {
    if (!source.openable) { notify(uiText('该来源地址已脱敏，不能打开原始页面。'), 'info'); return }
    onOpen?.()
    void openPreferredBrowserLink({ url: source.url, sessionId }).catch((failure) => notify(String(failure), 'error'))
  }
  const tooltip = tip(source.title, undefined, source.snippet || source.url)
  return <SourcesTemplate values={{ isIcon: form === 'icon', isChip: form === 'chip', isRow: form === 'row', domain, label: source.title || domain, snippet: source.snippet, hasSnippet: Boolean(source.snippet), aria: `${source.title} · ${domain}`, px: `${size}px`, lfs: `${Math.max(8, Math.round(size * 0.62))}px`, letter: (domain.slice(0, 1) || '?').toUpperCase(), lbg: PAL[hash % 6], src, showImg: ok, showGlobe: !ok && !publicHost, showLetter: !ok && publicHost, onErr: () => setBad(src),
    click: (event: SyntheticEvent<HTMLElement>) => { event.preventDefault(); event.stopPropagation(); fire() }, keydown: (event: KeyboardEvent<HTMLElement>) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); fire() } }, tipEnter: tooltip.enter, tipLeave: tooltip.leave }} />
}

/** 「全部来源」弹窗：来源条和头像堆叠共用一套，含焦点回收与 Tab 环。 */
function useSourcesOverlay(sources: readonly WebSource[], sessionId?: string) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useNativeSurfaceOverlay(open)
  const close = () => { setOpen(false); trigger.current?.focus() }
  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus() }
      if (event.key !== 'Tab') return
      const elements = [...root.current?.querySelectorAll<HTMLElement>('[tabindex="0"],button') ?? []]
      if (event.shiftKey && document.activeElement === elements[0]) { event.preventDefault(); elements.at(-1)?.focus() }
      else if (!event.shiftKey && document.activeElement === elements.at(-1)) { event.preventDefault(); elements[0]?.focus() }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [open])
  const overlay = open ? createPortal(<><div aria-hidden="true" onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 126 }} />
    <div ref={root} data-screen-label="全部来源" role="dialog" aria-label={uiText('全部来源')} aria-modal="true" style={{ position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: 'min(420px,88vw)', maxHeight: 'min(60vh,480px)', overflow: 'auto', padding: '6px', background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', borderRadius: '12px', boxShadow: 'var(--shadow-float)', zIndex: 127 }}>
      <div style={{ padding: '5px 9px 7px', fontSize: '11px', color: 'var(--text-faint)' }}>{uiText('全部来源')}</div>
      {sources.map((source) => <PrototypeSource key={source.id} source={source} form="row" size={16} sessionId={sessionId} onOpen={close} />)}
    </div></>, document.body) : null
  return { show: () => setOpen(true), trigger, overlay }
}

/** Direct conversion of the mother template's source strip and 全部来源 overlay. */
export function PrototypeSources({ sources, sessionId }: { sources: readonly WebSource[]; sessionId?: string }) {
  const uiText = usePrototypeText()
  const { show, trigger, overlay } = useSourcesOverlay(sources, sessionId)
  if (!sources.length) return null
  return <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginTop: '16px' }}>
    <span style={{ flex: 'none', fontSize: '11.5px', color: 'var(--text-faint)' }}>{uiText('来源')}</span>
    {sources.slice(0, 6).map((source) => <PrototypeSource key={source.id} source={source} form="chip" size={12} sessionId={sessionId} />)}
    {sources.length > 6 && <button ref={trigger} type="button" className="prototype-sources-more" onClick={show} aria-label={uiText('查看全部 {{count}} 个来源', { count: sources.length })} style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', height: '20px', padding: '0 8px', borderRadius: '5px', background: 'var(--code-bg)', fontSize: '11.5px', color: 'var(--text-secondary)', cursor: 'pointer' }}>+{sources.length - 6}</button>}
    {overlay}
  </div>
}

/**
 * 短行尾部的来源堆叠：最多三个站点图标叠在一起，后面跟 +N；整颗按钮点开就是「全部来源」。
 * 挂在哪条搜索 / 读网页短行后面，就只装那一段活动自己的来源。
 */
export function PrototypeSourceStack({ sources, sessionId }: { sources: readonly WebSource[]; sessionId?: string }) {
  const uiText = usePrototypeText()
  const { show, trigger, overlay } = useSourcesOverlay(sources, sessionId)
  if (!sources.length) return null
  const shown = sources.slice(0, 3)
  return <>
    <button ref={trigger} type="button" className="prototype-source-stack" onClick={show} aria-label={uiText('查看 {{count}} 个来源', { count: sources.length })} style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', height: '24px', padding: '0 8px 0 3px', marginLeft: '2px', borderRadius: '12px', cursor: 'pointer', color: 'var(--text-tertiary)' }}>
      {shown.map((source, index) => <span key={source.id} aria-hidden="true" style={{ boxSizing: 'content-box', display: 'inline-flex', width: '17px', height: '17px', borderRadius: '50%', overflow: 'hidden', border: '1.5px solid var(--surface-1)', background: 'var(--surface-2)', marginLeft: index ? '-6px' : 0, position: 'relative', zIndex: shown.length - index }}><PrototypeSource source={source} form="icon" size={17} /></span>)}
      {sources.length > shown.length && <span style={{ marginLeft: '5px', fontSize: '11px', lineHeight: 1 }}>+{sources.length - shown.length}</span>}
    </button>
    {overlay}
  </>
}

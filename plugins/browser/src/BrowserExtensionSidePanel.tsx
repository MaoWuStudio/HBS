// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import { Puzzle, X } from 'lucide-react'
import type { HbsBrowserExtensionsState } from '@hongbaoshu/frontend-api/plugin'
import { browserClient } from './bridge'
import { useNativeSurfacePreparation, useNativeSurfaceVisible, usePrototypeText } from './environment'

export function BrowserExtensionSidePanel({ visible }: { visible: boolean }) {
  const t = usePrototypeText(), nativeVisible = useNativeSurfaceVisible()
  const [panel, setPanel] = useState<HbsBrowserExtensionsState['sidePanel']>()
  const [frame, setFrame] = useState<HbsBrowserExtensionsState['sidePanelFrame']>()
  const [error, setError] = useState('')
  const viewport = useRef<HTMLDivElement>(null), image = useRef<HTMLImageElement>(null)
  const current = useRef(panel); current.current = panel
  const live = useRef(visible && nativeVisible); live.current = visible && nativeVisible
  useEffect(() => {
    let disposed = false, revision = 0
    const refresh = async () => {
      const request = ++revision
      try { const state = await browserClient.request('extensions', { action: 'list' }); if (!disposed && request === revision) setPanel(state.sidePanel) }
      catch (reason) { if (!disposed) setError(String(reason)) }
    }
    void refresh()
    const stop = browserClient.subscribe(event => { if (event.type === 'extensions') void refresh() })
    return () => { disposed = true; stop() }
  }, [])
  useEffect(() => { setFrame(undefined); setError('') }, [panel?.id])
  useNativeSurfacePreparation(async isCurrent => {
    const id = current.current?.id
    if (!id || !live.current) return true
    const previous = image.current?.naturalWidth ? frame : undefined
    try {
      const next = await browserClient.request('extensions', { action: 'side-panel-frame', id })
      if (!isCurrent() || current.current?.id !== id) return false
      flushSync(() => setFrame(next.sidePanelFrame))
      if (next.sidePanelFrame) {
        if (!image.current) throw new Error('browser_preview_unavailable')
        await image.current.decode()
      }
    } catch {
      if (!isCurrent() || current.current?.id !== id) return false
      flushSync(() => setFrame(previous))
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return isCurrent() && current.current?.id === id
  }, panel?.id)
  useEffect(() => {
    if (!panel) return
    const id = panel.id
    let disposed = false, raf = 0, pending = false, previous = ''
    const sync = () => {
      if (disposed) return
      const rect = viewport.current?.getBoundingClientRect()
      const bounds = live.current && rect && rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
      const key = JSON.stringify(bounds)
      if (!pending && key !== previous) {
        previous = key; pending = true
        void browserClient.request('extensions', { action: 'side-panel-bounds', id, bounds }).catch(reason => { if (!disposed) setError(String(reason)) }).finally(() => { pending = false })
      }
      raf = requestAnimationFrame(sync)
    }
    sync()
    return () => { disposed = true; cancelAnimationFrame(raf); void browserClient.request('extensions', { action: 'side-panel-bounds', id, bounds: null }).catch(() => {}) }
  }, [panel?.id])
  if (!panel) return null
  const rect = viewport.current?.getBoundingClientRect(), placement = frame?.presentation
  const geometry: CSSProperties = rect && placement ? { left: placement.x - rect.left, top: placement.y - rect.top, width: placement.width, height: placement.height } : { inset: 0, width: '100%', height: '100%' }
  return <aside aria-label={panel.title} data-browser-extension-side-panel hidden={!visible} style={{ width: 360, maxWidth: 'calc(100% - 96px)', flex: 'none', minWidth: 0, minHeight: 0, display: visible ? 'flex' : 'none', flexDirection: 'column', borderLeft: '1px solid var(--border-subtle)', background: 'var(--surface-1)' }}>
    <header style={{ display: 'flex', gap: 8, alignItems: 'center', height: 36, flex: 'none', padding: '0 8px 0 12px', borderBottom: '1px solid var(--border-subtle)' }}>
      {panel.icon ? <img src={panel.icon} width={18} height={18} alt="" /> : <Puzzle size={18} aria-hidden="true" />}
      <strong title={panel.title} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>{panel.title}</strong>
      <button type="button" className="hbs-browser-toolbar-action is-icon" title={t('关闭侧栏')} aria-label={t('关闭侧栏')} onClick={() => { void browserClient.request('extensions', { action: 'close-side-panel' }).then(state => setPanel(state.sidePanel)).catch(reason => setError(String(reason))) }}><X size={16} aria-hidden="true" /></button>
    </header>
    {(error || panel.error) && <div role="alert" style={{ padding: 10, fontSize: 12, color: 'var(--danger)' }}>{error || panel.error}</div>}
    <div ref={viewport} data-browser-extension-panel-viewport style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
      {frame && <img ref={image} data-browser-extension-panel-preview src={frame.dataUrl} alt={panel.title} style={{ display: 'block', position: 'absolute', ...geometry }} />}
    </div>
  </aside>
}

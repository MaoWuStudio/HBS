// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import './ActivityPreview.css'

export type PreviewPhase = 'running' | 'waiting' | 'paused' | 'ready' | 'failed' | 'settled'

/** Visibility is local to a surface. Losing it never cancels the underlying task. */
export function usePreviewVisible(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!element || !enabled) return
    let inside = typeof IntersectionObserver === 'undefined'
    const refresh = () => setVisible(inside && !document.hidden)
    const observer = inside ? null : new IntersectionObserver(entries => { inside = entries.at(-1)?.isIntersecting === true; refresh() })
    observer?.observe(element)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => { observer?.disconnect(); document.removeEventListener('visibilitychange', refresh) }
  }, [ref, enabled])
  return enabled && visible
}

/** Providers own frames and actions. This shell owns disclosure and transient chrome. */
export function ActivityPreview({ phase, header, children, toolbar, timeline, pinned, compact, label }: {
  phase: PreviewPhase; header?: ReactNode; children?: ReactNode; toolbar?: ReactNode; timeline?: ReactNode
  pinned?: boolean; compact?: boolean; label: string
}) {
  const [awake, setAwake] = useState(false)
  const [dragging, setDragging] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  function wake(touch = false) {
    setAwake(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setAwake(false), touch ? 3200 : phase === 'running' ? 1800 : 3500)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  return <div className="hbs-activity-preview" data-phase={phase} role="group" aria-label={label}>
    {header}
    {!compact && <div className="hbs-activity-stage" data-awake={!!pinned || dragging || awake}
      onPointerEnter={e => { if (e.pointerType !== 'touch') wake() }}
      onPointerMove={e => wake(e.pointerType === 'touch')}
      onPointerDown={e => { wake(e.pointerType === 'touch'); setDragging(true) }}
      onPointerUp={e => { setDragging(false); wake(e.pointerType === 'touch') }}
      onLostPointerCapture={() => setDragging(false)} onPointerCancel={() => setDragging(false)}
      onPointerLeave={e => { if (e.pointerType !== 'touch') { setAwake(false); if (!e.buttons) setDragging(false) } }}
      onWheel={() => wake()}>
      {children}
      {toolbar && <div className="hbs-activity-over hbs-activity-top">{toolbar}</div>}
      {timeline && <div className="hbs-activity-over hbs-activity-bottom">{timeline}</div>}
    </div>}
  </div>
}

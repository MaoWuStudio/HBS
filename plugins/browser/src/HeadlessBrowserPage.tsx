// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HbsBrowserControlSession, HbsBrowserPageFrame, HbsBrowserPageInput, HbsBrowserPageTarget, HbsBrowserPresentationRequest } from '@hongbaoshu/frontend-api/plugin'
import { browserClient } from './bridge'
import { useBrowserEnvironment, usePrototypeText } from './environment'

const POINTER_SIZE = 32

export function HeadlessBrowserPage({ target, session, visible, live = true, refreshRequest = 0, presentations = [], onContextMenu }: { target: Extract<HbsBrowserPageTarget, { engine: 'headless' }>; session?: HbsBrowserControlSession; visible: boolean; live?: boolean; refreshRequest?: number; presentations?: readonly HbsBrowserPresentationRequest[]; onContextMenu?: (x: number, y: number) => void }) {
  const text = usePrototypeText()
  const { nativeVisible } = useBrowserEnvironment()
  const [observedFrame, setFrame] = useState<HbsBrowserPageFrame | null>(null), [error, setError] = useState<string | null>(null)
  const frame = observedFrame?.target.engine === 'headless' && observedFrame.target.sessionId === target.sessionId && observedFrame.target.connectionId === target.connectionId && observedFrame.target.tabId === target.tabId ? observedFrame : null
  const [refresh, setRefresh] = useState(0)
  const [now, setNow] = useState(Date.now)
  const acknowledged = useRef(new Set<string>())
  const image = useRef<HTMLImageElement>(null), input = useRef<HTMLTextAreaElement>(null), cursor = useRef<HTMLDivElement>(null)
  const pointerSequence = useRef<number | undefined>(undefined), previousPoint = useRef<{ x: number; y: number } | null>(null)
  const composing = useRef(false), inputTail = useRef(Promise.resolve())
  // A stale live frame is a viewing condition; it never terminates the browser task.
  const stale = Boolean(live && frame && now - frame.capturedAt > 3000)
  const canInput = Boolean(visible && live && !stale && !error && frame && frame.documentRevision === session?.tabs.find(tab => tab.id === target.tabId)?.documentRevision && session?.connected && session.capabilities?.input && session.control?.phase === 'human')
  const inputEnabled = useRef(canInput); inputEnabled.current = canInput
  const acknowledge = useCallback(async () => {
    if (!visible || !nativeVisible || !frame) return
    for (const request of presentations) if (!acknowledged.current.has(request.id) && request.target.engine === 'headless' && request.target.sessionId === target.sessionId && request.target.connectionId === target.connectionId && request.target.tabId === target.tabId) {
      acknowledged.current.add(request.id)
      try { await browserClient.request('settlePresentation', { requestId: request.id, reason: session?.connected ? 'displayed' : 'target_unavailable' }) }
      catch (failure) { acknowledged.current.delete(request.id); throw failure }
    }
  }, [visible, nativeVisible, presentations, target, session?.connected, frame])
  useEffect(() => { if (image.current?.complete && image.current.naturalWidth) void acknowledge().catch(failure => setError(String(failure))) }, [acknowledge, frame?.dataUrl])
  useEffect(() => { if (!visible || !live) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [visible, live])
  useEffect(() => {
    if (!visible) return
    let disposed = false, timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        const next = await browserClient.request('getPageFrame', { target })
        if (!disposed) { if (next) setFrame(next); setError(null) }
      } catch (failure) { if (!disposed) setError(String(failure)) }
      if (!disposed && live && session?.connected && session.capabilities?.live) timer = setTimeout(() => { void read() }, 100)
    }
    void read()
    return () => { disposed = true; clearTimeout(timer) }
  }, [target, visible, session?.connected, session?.capabilities?.live, refresh, refreshRequest, live])
  useEffect(() => {
    const node = cursor.current, bounds = image.current?.getBoundingClientRect(), pointer = frame?.pointer
    if (!node || !bounds || !frame || !pointer || !live || stale || error || !session?.connected || !['running', 'waiting'].includes(session.control?.phase ?? '')) { if (node) node.style.opacity = '0'; previousPoint.current = null; return }
    const scale = Math.min(bounds.width / frame.width, bounds.height / frame.height)
    const point = { x: pointer.x * scale - POINTER_SIZE / 6, y: pointer.y * scale - POINTER_SIZE / 8 }
    node.style.opacity = '1'; node.style.transform = `translate(${point.x}px,${point.y}px)`
    if (pointerSequence.current !== pointer.sequence && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (previousPoint.current) {
        node.animate([{ transform: `translate(${previousPoint.current.x}px,${previousPoint.current.y}px)` }, { transform: node.style.transform }], { duration: 110, easing: 'ease-out' })
        const previous = previousPoint.current, dx = point.x - previous.x, dy = point.y - previous.y, distance = Math.hypot(dx, dy)
        if (distance > 12) {
          const trail = document.createElement('div')
          Object.assign(trail.style, { position: 'absolute', pointerEvents: 'none', left: `${previous.x}px`, top: `${previous.y}px`, width: `${distance}px`, height: '6px', borderRadius: '3px', transformOrigin: '0 50%', transform: `rotate(${Math.atan2(dy, dx)}rad)`, background: 'linear-gradient(90deg,transparent,var(--accent-soft))', filter: 'blur(1.5px)' })
          node.parentElement?.append(trail)
          trail.animate([{ opacity: .6 }, { opacity: 0 }], { duration: 240 }).onfinish = () => trail.remove()
        }
      }
      if (pointerSequence.current !== undefined && pointer.action !== 'move') node.firstElementChild?.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(-6deg)', offset: .4 }, { transform: 'rotate(3deg)', offset: .75 }, { transform: 'rotate(0deg)' }], { duration: 220, easing: 'ease-in-out' })
    }
    pointerSequence.current = pointer.sequence; previousPoint.current = point
  }, [frame, session?.connected, session?.control?.phase, live, stale, error])
  const send = (event: HbsBrowserPageInput) => {
    const observed = frame
    if (!inputEnabled.current || !observed) return
    inputTail.current = inputTail.current.then(async () => {
      if (!inputEnabled.current) throw new Error(text('页面已交还 AI，未发送这次输入。'))
      await browserClient.request('sendPageInput', { target, documentRevision: observed.documentRevision, input: event })
      setError(null)
    }).catch(failure => {
      setError(String(failure))
      if (event.type === 'text' && input.current) input.current.value = event.text + input.current.value
    })
  }
  const flushText = () => {
    if (composing.current || !inputEnabled.current || !input.current?.value) return
    const value = input.current.value; input.current.value = ''; send({ type: 'text', text: value })
  }
  const click = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('button,textarea')) return
    if (!canInput || !frame || !image.current) return
    const bounds = image.current.getBoundingClientRect(), scale = Math.min(bounds.width / frame.width, bounds.height / frame.height)
    const x = (event.clientX - bounds.left) / scale, y = (event.clientY - bounds.top) / scale
    if (x < 0 || y < 0 || x > frame.width || y > frame.height) return
    input.current?.focus({ preventScroll: true })
    send({ type: 'click', x, y, button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left', clickCount: event.detail === 2 ? 2 : 1 })
  }
  return <div data-headless-page={target.tabId} style={{ width: '100%', height: '100%', minHeight: 0, position: 'relative', overflow: 'hidden' }} onContextMenu={event => { if (onContextMenu) { event.preventDefault(); onContextMenu(event.clientX, event.clientY) } }} onPointerDown={click} onWheel={event => { if (canInput) send({ type: 'scroll', deltaX: event.deltaX, deltaY: event.deltaY }) }}>
    {frame ? <img ref={image} src={frame.dataUrl} alt={text('无头浏览器画面')} draggable={false} onLoad={() => { void acknowledge().catch(failure => setError(String(failure))) }} style={{ width: '100%', height: '100%', objectFit: 'contain', objectPosition: 'top left', display: 'block', userSelect: 'none' }} /> : <div style={{ padding: 16, color: 'var(--text-tertiary)' }}>{text(session?.connected ? '尚未收到页面画面' : '原页面已失去连接')}</div>}
    <div ref={cursor} aria-hidden style={{ position: 'absolute', left: 0, top: 0, width: POINTER_SIZE, height: POINTER_SIZE, opacity: 0, pointerEvents: 'none' }}><div style={{ width: POINTER_SIZE, height: POINTER_SIZE, transformOrigin: '16.666667% 12.5%' }}><svg width={POINTER_SIZE} height={POINTER_SIZE} viewBox="0 0 24 24" style={{ display: 'block', overflow: 'visible', filter: 'drop-shadow(0 0 5px var(--accent-soft))' }}><path d="M4 3l15 7-6.5 1.8L10.7 18z" fill="var(--accent)" stroke="var(--surface-1)" strokeWidth="1.3" strokeLinejoin="round" /></svg></div></div>
    <textarea ref={input} aria-label={text('向网页输入')} tabIndex={canInput ? 0 : -1} disabled={!canInput} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false; flushText() }} onChange={flushText}
      onKeyDown={event => { if (event.nativeEvent.isComposing || composing.current) return; if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey || (event.ctrlKey || event.metaKey) && ['v', 'c'].includes(event.key.toLowerCase())) return; event.preventDefault(); send({ type: 'key', key: [event.ctrlKey ? 'Control' : '', event.metaKey ? 'Meta' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', event.key].filter(Boolean).join('+') }) }}
      style={{ position: 'absolute', left: 0, top: 0, opacity: 0, width: 1, height: 1, padding: 0, pointerEvents: 'none' }} />
    {(error || frame && (!session?.connected || !session.capabilities?.live || !live || stale)) && <div role={error ? 'alert' : 'status'} style={{ position: 'absolute', left: 8, right: 8, bottom: 8, padding: '6px 8px', borderRadius: 7, background: 'var(--surface-elevated)', color: 'var(--text-secondary)', fontSize: 11 }}>
      {error || text(!session?.connected ? '已断开，显示最后画面' : stale ? '画面暂未更新，请刷新后再操作' : '最近截图，只读')}{frame && ` · ${new Date(frame.capturedAt).toLocaleTimeString()}`}
      {session?.connected && <button type="button" onClick={event => { event.stopPropagation(); setRefresh(value => value + 1) }} style={{ marginLeft: 8 }}>{text('刷新画面')}</button>}
    </div>}
  </div>
}

// SPDX-License-Identifier: MPL-2.0
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Scan, Undo2, X } from 'lucide-react'
import type { ReviewRegion } from '@shared/chat/chatAttachmentSource'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import { insertComposerReference, type ComposerInsertionTarget } from '../composer/composerInsertion'
import { watchFrameMark, locationLabel, type DeliveryIdentity } from './deliveryPlayback'
import './FrameReview.css'

export type FrozenFrame = { caption?: string; url: string; quote: ChatUserTurnDraftQuote; target?: ComposerInsertionTarget }
export type VideoReview = (id: DeliveryIdentity, png: string, time: number) => FrozenFrame

export function videoReview(name: string, target?: ComposerInsertionTarget, sourceMessageId?: string): VideoReview {
  return (id, png, startSec) => {
    const media = { kind: 'video' as const, revision: id.revision, artifactId: id.artifactId, startSec }
    return { target, url: 'data:image/png;base64,' + png, quote: {
      sourceRole: id.source ? 'assistant' : 'user', sourceLabel: name, text: name + ' · ' + locationLabel(media),
      scope: 'selection', ...(id.source ? { source: { ...id.source, media } } : { sourceMessageId, media }),
    } }
  }
}

function annotate(frame: FrozenFrame, image: HTMLImageElement, box: ReviewRegion, note: string) {
  const canvas = document.createElement('canvas')
  const w = canvas.width = image.naturalWidth, h = canvas.height = image.naturalHeight
  const g = canvas.getContext('2d')
  if (!g || !w || !h) throw new Error('frame_unavailable')
  g.drawImage(image, 0, 0)
  for (const [color, scale] of [['#ffffff', 1.9], ['#dc4219', 1]] as const) {
    g.lineWidth = scale * Math.max(2, Math.min(w, h) / 280)
    g.strokeStyle = color
    g.strokeRect(box.x*w, box.y*h, box.width*w, box.height*h)
  }
  const preview = canvas.toDataURL('image/png')
  const content = preview.split(',')[1]
  if (!content) throw new Error('frame_unavailable')
  const id = crypto.randomUUID()
  const quote = frame.quote
  const source = quote.source
  const located = source && 'workspacePath' in source && source.scene
    ? { source: { ...source, scene: { ...source.scene, region: box } } }
    : source && 'workspacePath' in source && source.media
      ? { source: { ...source, media: { ...source.media, region: box } } }
      : quote.media ? { media: { ...quote.media, region: box } } : {}
  const bounds = [box.x, box.y, box.width, box.height].map(n => (n * 100).toFixed(2) + '%').join(', ')
  insertComposerReference({
    kind: 'annotation', mode: 'attach', fixed: true,
    quote: { ...quote, ...located, annotation: { id, note }, text: quote.text + ' · [x, y, w, h] ' + bounds },
    attachments: [{ type: 'image', name: (quote.sourceLabel || 'frame') + '-review.png',
      mimeType: 'image/png', content, preview, annotationIds: [id] }],
  }, frame.target)
}

const clamp = (x: number, max = 1) => Math.max(0, Math.min(x, max))
const centered: ReviewRegion = { x: .35, y: .35, width: .3, height: .3 }

export function VideoFrameMark({ media }: { media: HTMLMediaElement | null }) {
  const [box, setBox] = useState<ReviewRegion>()
  const [style, setStyle] = useState<ReviewRegion>()
  useEffect(() => {
    if (!media) return
    return watchFrameMark(media, setBox)
  }, [media])
  useEffect(() => {
    if (!box || !(media instanceof HTMLVideoElement)) return
    const measure = () => {
      const scale = Math.min(media.clientWidth / media.videoWidth, media.clientHeight / media.videoHeight)
      if (!(scale > 0 && Number.isFinite(scale))) return
      const w = scale * media.videoWidth, h = scale * media.videoHeight
      setStyle({ x: media.offsetLeft + (media.clientWidth - w)/2 + box.x*w,
        y: media.offsetTop + (media.clientHeight - h)/2 + box.y*h, width: box.width*w, height: box.height*h })
    }
    measure()
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    resize?.observe(media)
    if (media.parentElement) resize?.observe(media.parentElement)
    media.addEventListener('loadedmetadata',measure)
    return () => { resize?.disconnect(); media.removeEventListener('loadedmetadata', measure) }
  }, [box, media])
  return box && media && style ? <span aria-hidden="true" className="hbs-review-mark"
    style={{ left: style.x, top: style.y, width: style.width, height: style.height }} /> : null
}

export function FrameReview({ frame, close }: { frame: FrozenFrame; close: () => void }) {
  const { locale, runtimeLocale } = useI18n()
  const t = (zh: string, en: string) => (runtimeLocale ?? locale).startsWith('zh') ? zh : en
  const dialog = useRef<HTMLDialogElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const start = useRef<{ x: number; y: number; pointer: number } | undefined>(undefined)
  const [box, setBox] = useState<ReviewRegion>()
  const [note, setNote] = useState('')
  const [error, setError] = useState(false)
  const [ready, setReady] = useState(false)
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: close })
  function point(e: PointerEvent) {
    const rect = image.current!.getBoundingClientRect()
    return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) }
  }
  function drag(e: PointerEvent) {
    const from = start.current
    if (!from || e.pointerId !== from.pointer) return
    const to = point(e)
    const width = Math.abs(to.x - from.x), height = Math.abs(to.y - from.y)
    setBox(width < .003 || height < .003
      ? { x: clamp(from.x - .05, .9), y: clamp(from.y - .05, .9), width: .1, height: .1 }
      : { x: Math.min(from.x,to.x), y: Math.min(from.y,to.y), width, height })
  }
  const label = t('框选画面并批注','Annotate a region')
  return createPortal(<dialog ref={dialog} className="hbs-frame-review" aria-label={label}
    onKeyDown={e => e.stopPropagation()}>
    <header><Scan size={17} /><strong title={frame.quote.text}>{frame.caption ?? frame.quote.text}</strong>
      <button type="button" data-hbs-tooltip={t('重置选区','Reset area')} aria-label={t('重置选区','Reset area')} disabled={!box} onClick={() => setBox(undefined)}><Undo2 size={16} /></button>
      <button type="button" aria-label={t('关闭','Close')} onClick={close}><X size={17} /></button>
    </header>
    <div className="hbs-frame-review-stage">
      <button type="button" className="hbs-frame-review-image" aria-label={label}
        data-hbs-tooltip={t('拖动框选，方向键移动，Shift + 方向键调整大小','Drag to select. Arrows move. Shift + arrows resize.')} aria-description={t('拖动框选，方向键移动，Shift + 方向键调整大小','Drag to select. Arrows move. Shift + arrows resize.')}
        onPointerDown={e => {
          if (!ready || !e.isPrimary || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          start.current = { ...point(e), pointer: e.pointerId }
          drag(e)
        }} onPointerMove={drag} onPointerUp={e => { drag(e); start.current = undefined }}
        onLostPointerCapture={() => { start.current = undefined }}
        onKeyDown={e => {
          if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setBox(centered); return }
          const dx = e.key === 'ArrowLeft' ? -.01 : e.key === 'ArrowRight' ? .01 : 0
          const dy = e.key === 'ArrowUp' ? -.01 : e.key === 'ArrowDown' ? .01 : 0
          if (!dx && !dy) return
          e.preventDefault()
          const b = box ?? centered
          setBox(e.shiftKey ? { ...b, width: Math.max(Math.min(b.width,.01),clamp(b.width+dx,1-b.x)), height: Math.max(Math.min(b.height,.01),clamp(b.height+dy,1-b.y)) }
            : { ...b, x: clamp(b.x+dx,1-b.width), y: clamp(b.y+dy,1-b.height) })
        }}>
        <img ref={image} src={frame.url} alt={frame.quote.sourceLabel} draggable={false} onLoad={() => setReady(true)} onError={() => setError(true)} />
        {box && <span style={{ left: box.x*100+'%', top: box.y*100+'%', width: box.width*100+'%', height: box.height*100+'%' }} />}
      </button>
    </div>
    <footer>
      <textarea aria-label={t('批注意见','Comment')} rows={2} value={note} placeholder={t('框选一处，写下修改意见…','Select an area and describe the change…')} onChange={e => setNote(e.target.value)} />
      <button type="button" disabled={!box || !ready || !note.trim()} onClick={() => {
        if (!box || !image.current) return
        try { annotate(frame, image.current, box, note.trim()); close() } catch { setError(true) }
      }}>{t('加入草稿','Add to draft')}</button>
    </footer>
    {error && <div role="alert">{t('批注图片不可用，请重新截取画面。','Image unavailable. Capture the frame again.')}</div>}
  </dialog>, document.body)
}

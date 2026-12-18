// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { AudioLines, Film, X } from 'lucide-react'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { mediaTime, seekDelivery } from './deliveryPlayback'
import './MediaTimeline.css'

/** Preserve transients on every channel, including anti-phase stereo. */
export function waveformPeaks(buffer: Pick<AudioBuffer,'length'|'numberOfChannels'|'getChannelData'>, bins: number) {
  const peaks = new Float32Array(bins)
  for (let track = 0; track < buffer.numberOfChannels; track++) {
    const samples = buffer.getChannelData(track)
    for (let i = 0; i < bins; i++) {
      const start = Math.floor(i * samples.length / bins)
      const end = Math.max(start + 1, Math.floor((i + 1) * samples.length / bins))
      for (let n = start; n < end; n++) peaks[i] = Math.max(peaks[i], Math.abs(samples[n] ?? 0))
    }
  }
  return peaks
}

async function drawAudio(ctx: CanvasRenderingContext2D, url: string, signal: AbortSignal) {
  const reply = await fetch(url, { signal })
  if (!reply.ok) throw new Error('audio_read_failed')
  const bytes = await reply.arrayBuffer()
  signal.throwIfAborted()
  const decoder = new OfflineAudioContext(1, 1, 16000)
  const samples = await decoder.decodeAudioData(bytes)
  signal.throwIfAborted()
  const peaks = waveformPeaks(samples, Math.floor(ctx.canvas.width / 4))
  ctx.fillStyle = getComputedStyle(ctx.canvas).color
  const peak = peaks.reduce((max, v) => Math.max(max, v), 0)
  peaks.forEach((p, x) => {
    const h = Math.max(2, (peak ? p / peak : 0) * ctx.canvas.height * .94)
    ctx.fillRect(x * 4, (ctx.canvas.height - h) / 2, 3, h)
  })
}

function until(el: HTMLVideoElement, event: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = (e: Event) => {
      el.removeEventListener(event, done)
      el.removeEventListener('error', done)
      signal.removeEventListener('abort', done)
      if (e.type === event) resolve()
      else reject(new Error('video_preview_failed'))
    }
    el.addEventListener(event, done)
    el.addEventListener('error', done)
    signal.addEventListener('abort', done)
  })
}

async function drawFilm(ctx: CanvasRenderingContext2D, url: string, signal: AbortSignal) {
  // Never seek the user's playing instance when sampling the filmstrip.
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.muted = true
  try {
    // A detached decoder can fire loadeddata and seeked before Chromium has
    // made its first frame drawable. Wait for presentation before sampling.
    const loaded = until(video, 'loadeddata', signal).then(() => {
      if (!(video.duration > 0) || !Number.isFinite(video.duration) || !video.videoWidth) throw new Error('video_invalid')
    })
    const firstFrame = new Promise<void>((resolve, reject) => {
      const cancel = () => {
        video.cancelVideoFrameCallback(ticket)
        reject(signal.reason)
      }
      const ticket = video.requestVideoFrameCallback(() => {
        signal.removeEventListener('abort', cancel)
        resolve()
      })
      signal.addEventListener('abort', cancel, { once: true })
    })
    video.src = url
    await Promise.all([loaded, firstFrame])
    signal.throwIfAborted()
    const { width, height } = ctx.canvas
    const count = Math.max(1, Math.round(width / (height * 1.7)))
    const tile = width / count
    const scale = Math.max(tile / video.videoWidth, height / video.videoHeight)
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted()
      const ready = until(video, 'seeked', signal)
      video.currentTime = (i + .5) * video.duration / count
      await ready
      signal.throwIfAborted()
      ctx.drawImage(video, (video.videoWidth - tile / scale) / 2, (video.videoHeight - height / scale) / 2,
        tile / scale, height / scale, i * tile, 0, tile - 1, height)
    }
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}

function TimelineArtwork({ url, video }: { url: string; video: boolean }) {
  const { locale, runtimeLocale } = useI18n()
  const zh = (runtimeLocale ?? locale).startsWith('zh')
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const view = canvas.current
    if (!view) return
    const controller = new AbortController()
    const render = async () => {
      const ctx = view.getContext('2d')
      if (!ctx) throw new Error('canvas_unavailable')
      view.width = Math.round(Math.max(1, view.clientWidth) * 2)
      view.height = 80
      await (video ? drawFilm : drawAudio)(ctx, url, controller.signal)
    }
    void render().then(() => { if (!controller.signal.aborted) setStatus('ready') },
      () => { if (!controller.signal.aborted) setStatus('failed') })
    return () => controller.abort()
  }, [url, video])
  return <>
    <canvas ref={canvas} />
    {status !== 'ready' && <span role="status">{status === 'loading' ? (zh ? '正在读取…' : 'Loading…') : (zh ? '无法解析，仍可正常播放' : 'Preview unavailable')}</span>}
  </>
}

// Keep one muted decoder for the hover session. While a seek is in flight,
// keep the previous frame and only request the latest pointer position next.
function HoverFrame({ url, time }: { url: string; time: number }) {
  const ref = useRef<HTMLVideoElement>(null)
  const [failed, setFailed] = useState(false)
  const update = () => {
    const el = ref.current
    if (!el || el.seeking || !Number.isFinite(el.duration) || el.duration <= 0) return
    const target = Math.min(time, Math.max(0, el.duration - 0.001))
    if (Math.abs(el.currentTime - target) > 0.001) el.currentTime = target
  }
  useEffect(update, [time])
  return failed ? null : <video aria-hidden="true" ref={ref} muted playsInline preload="auto" src={url}
    onLoadedMetadata={update} onSeeked={update} onError={() => setFailed(true)} />
}

type Marker = { readonly timeSec: number; readonly label: string }
type Selection = { startSec: number; endSec: number }

function useTimelineLabel(video: boolean) {
  const { locale, runtimeLocale } = useI18n()
  const zh = (runtimeLocale ?? locale).startsWith('zh')
  return video ? zh ? '视频时间轴' : 'Filmstrip' : zh ? '音频波形' : 'Waveform'
}

export function LightboxTimeline({ media, url, video, time, duration, markers, selection, onSeek }: {
  media: HTMLMediaElement; url: string; video: boolean; time: number; duration: number
  onSeek: (time: number) => void
  markers?: readonly Marker[]; selection?: Selection
}) {
  const uiText = usePrototypeText()
  const label = useTimelineLabel(video)
  const [film, setFilm] = useState(false)
  const [hover, setHover] = useState<{ time: number; label?: string }>()
  const [focused, setFocused] = useState<Marker>()
  const pointer = useRef<{ width: number; exact: boolean } | null>(null)
  const available = Boolean(parseWorkbenchMediaUrl(url) || /^(blob:|data:(?:audio|video)\/)/iu.test(url))
  const expanded = available && film
  const points = markers?.filter(m => m.timeSec >= 0 && m.timeSec <= duration) ?? []
  const seekable = duration > 0 && Number.isFinite(duration)
  const seek = (seconds: number) => {
    seekDelivery(media, seconds)
    onSeek(seconds)
  }
  const position = (sec: number) => Math.max(0, Math.min(1, sec / duration)) * 100 + '%'
  const nearby = (sec: number, width: number) => {
    let nearest: Marker | undefined
    let distance = width > 0 ? duration * 5 / width : 0
    for (const point of points) {
      const delta = Math.abs(point.timeSec - sec)
      if (delta <= distance) { nearest = point; distance = delta }
    }
    return nearest
  }
  const preview = (event: PointerEvent<HTMLInputElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    if (!seekable || width <= 10) return
    const span = width - 10 // native 10px thumb
    const sec = Math.max(0, Math.min(1, (event.clientX - left - 5) / span)) * duration
    const point = event.altKey ? undefined : nearby(sec, span)
    setHover({ time: point?.timeSec ?? sec, label: point?.label })
    if (pointer.current) pointer.current.exact = event.altKey
    return sec
  }
  const hint = focused ? { time: focused.timeSec, label: focused.label } : hover
  return <div className="hbs-media-scrub" data-film={expanded}>
    {available && <button type="button" className="hbs-minimal-player__btn hbs-minimal-player__btn--icon"
      aria-label={label} aria-pressed={expanded} data-hbs-tooltip={label} onClick={() => setFilm(!film)}>
      {video ? <Film size={15} /> : <AudioLines size={15} />}
    </button>}
    <div className="hbs-media-scrub__track" onPointerLeave={() => setHover(undefined)}>
      {expanded && <div className="hbs-media-timeline-track"><TimelineArtwork key={url} url={url} video={video} /></div>}
      {selection && seekable && <i className="hbs-media-scrub__selection" style={{ left: position(selection.startSec), right: position(duration - selection.endSec) }} />}
      <input type="range" className="hbs-minimal-player__range" aria-label={uiText('播放进度')}
        min={0} max={seekable ? duration : 1} step="any" disabled={!seekable}
        value={seekable ? Math.min(time, duration) : 0} aria-valuetext={mediaTime(time, true) + ' / ' + mediaTime(duration)}
        style={{ '--attr-max': duration || 1, '--control-value': time } as CSSProperties}
        onPointerDown={event => {
          if (event.button !== 0) return
          pointer.current = { width: event.currentTarget.getBoundingClientRect().width - 10, exact: event.altKey }
          const sec = preview(event)
          // A click inside the native thumb otherwise never fires a change event.
          if (event.altKey && sec !== undefined) seek(sec)
        }}
        onPointerMove={preview}
        onPointerUp={() => { pointer.current = null }}
        onPointerCancel={() => { pointer.current = null; setHover(undefined) }}
        onBlur={() => { pointer.current = null }}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
          event.stopPropagation()
          event.preventDefault()
          const step = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -0.1 : 0.1
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? duration : media.currentTime + step
          seek(Math.min(duration, Math.max(0, next)))
        }}
        onChange={event => {
          const sec = event.currentTarget.valueAsNumber
          const point = pointer.current && !pointer.current.exact ? nearby(sec, pointer.current.width) : undefined
          seek(point?.timeSec ?? sec)
        }} />
      {seekable && points.map((point, index) => <button key={index} type="button" className="hbs-media-scrub__point"
        aria-label={mediaTime(point.timeSec) + ' ' + point.label} style={{ left: position(point.timeSec) }}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setFocused(point) }}
        onBlur={() => setFocused(undefined)}
        onPointerEnter={() => setHover({ time: point.timeSec, label: point.label })}
        onClick={() => {
          seek(point.timeSec)
          void Promise.resolve(media.play()).catch(() => {})
        }} />)}
      {seekable && hint && <div className="hbs-media-scrub__hint" style={{ left: position(hint.time) }}>
        {available && video && <HoverFrame key={url} url={url} time={hint.time} />}
        <span>{mediaTime(hint.time, !Number.isInteger(hint.time))}{hint.label && ' · ' + hint.label}</span>
      </div>}
    </div>
  </div>
}

export function MediaTimeline({ media, url, video, selection }: {
  media: HTMLMediaElement | null; url: string; video: boolean; selection?: Selection
}) {
  const label = useTimelineLabel(video)
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(0)
  const [hover, setHover] = useState<number>()
  const duration = media?.duration ?? 0
  useEffect(() => {
    if (!open || !media) return
    const update = () => setNow(media.currentTime)
    update()
    media.addEventListener('timeupdate', update)
    return () => media.removeEventListener('timeupdate', update)
  }, [open, media])
  if (!media || (!parseWorkbenchMediaUrl(url) && !/^(blob:|data:(?:audio|video)\/)/iu.test(url))) return null
  const seekable = duration > 0 && Number.isFinite(duration)
  return <div className="hbs-media-timeline" data-open={open}>
    <button type="button" data-hbs-tooltip={label} aria-label={label} aria-expanded={open} onClick={() => { setOpen(!open); setHover(undefined) }}>
      {open ? <X size={15} /> : video ? <Film size={15} /> : <AudioLines size={15} />}
    </button>
    {open && <div className="hbs-media-timeline-track">
      <TimelineArtwork key={url} url={url} video={video} />
      {seekable && <>
        {selection && <i style={{ left: selection.startSec/duration*100+'%', width: (selection.endSec-selection.startSec)/duration*100+'%' }} />}
        <b style={{ left: now/duration*100+'%' }} />
        {hover !== undefined && <output style={{ left: Math.min(87,Math.max(13,hover*100))+'%' }}>{mediaTime(hover*duration,true)}</output>}
        <input type="range" min={0} max={duration} step="any" value={now} aria-label={label} aria-valuetext={mediaTime(now,true)}
          onChange={e => { media.pause(); seekDelivery(media, e.target.valueAsNumber); setNow(e.target.valueAsNumber) }}
          onPointerLeave={() => setHover(undefined)} onPointerMove={e => {
            const r = e.currentTarget.getBoundingClientRect()
            setHover(Math.min(1,Math.max(0,(e.clientX-r.left)/r.width)))
          }} />
      </>}
    </div>}
  </div>
}

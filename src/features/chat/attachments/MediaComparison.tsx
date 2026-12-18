// SPDX-License-Identifier: MPL-2.0
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Pause, Play, Volume2, VolumeX, X } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import type { WorkbenchMediaLightboxItem } from './WorkbenchMediaLightbox'
import { mediaTime } from './deliveryPlayback'
import './MediaComparison.css'

export type ComparisonSource = { item: WorkbenchMediaLightboxItem; url?: string }

/** Local preview only. Use the longer track as the clock and let the shorter stop at its last frame. */
export function MediaComparison({ pair, initialTime, close }: {
  pair: [ComparisonSource, ComparisonSource]; initialTime: number; close: () => void
}) {
  const { locale, runtimeLocale } = useI18n()
  const t = (zh: string, en: string) => (runtimeLocale ?? locale).startsWith('zh') ? zh : en
  const dialog = useRef<HTMLDialogElement>(null)
  const tracks = useRef<(HTMLMediaElement | null)[]>([])
  const [time,setTime] = useState(initialTime)
  const [duration,setDuration] = useState(0)
  const [playing,setPlaying] = useState(false)
  const [audible,setAudible] = useState(1)
  const [error,setError] = useState(false)
  const active = useRef(0)
  const kind = pair[0].item.kind
  const timed = kind === 'video' || kind === 'audio'
  const pause = () => {
    active.current++
    for (const track of tracks.current) if (track && !track.paused) track.pause()
    setPlaying(false)
  }
  const seek = (seconds: number) => {
    for (const track of tracks.current) if (track && track.readyState) track.currentTime = Math.min(track.duration, seconds)
    setTime(seconds)
  }
  const fail = () => { pause(); setError(true) }
  const toggle = async () => {
    if (playing) {
      pause()
      const [a,b] = tracks.current
      if (a && b) seek((a.duration > b.duration ? a : b).currentTime)
      return
    }
    const turn = ++active.current
    const begin = time >= duration ? 0 : time
    seek(begin)
    setPlaying(true)
    try { await Promise.all(tracks.current.map(track => track && begin < track.duration ? track.play() : undefined)) }
    catch { if (active.current === turn) fail() }
  }
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: close })
  useEffect(() => {
    const el = dialog.current!
    const media = [...el.querySelectorAll<HTMLMediaElement>('audio,video')]
    return () => {
      active.current++
      for (const track of media) if (!track.paused) track.pause()
    }
  }, [])
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = () => {
      const [a,b] = tracks.current
      if (!a || !b) return
      const [clock, follower] = a.duration > b.duration ? [a,b] : [b,a]
      setTime(clock.currentTime)
      if (clock.ended) { pause(); seek(clock.duration); return }
      const position = Math.min(follower.duration,clock.currentTime)
      if (!follower.seeking && Math.abs(position-follower.currentTime) > .08) follower.currentTime = position
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])
  const loaded = () => {
    const [a,b] = tracks.current
    if (!a || !b || ![a,b].every(track => Number.isFinite(track.duration) && track.duration > 0)) return
    const length = Math.max(a.duration,b.duration)
    setDuration(length)
    seek(Math.min(initialTime,length))
  }
  const label = t('并排对照','Compare side by side')
  return createPortal(<dialog className="hbs-comparison" ref={dialog} aria-label={label}
    onKeyDown={e => e.stopPropagation()}>
    <header><strong>{label}</strong><button type="button" aria-label={t('关闭','Close')} onClick={close}><X size={18} /></button></header>
    <div className="hbs-comparison-grid">{pair.map(({ item, url },i) => {
      const mediaProps = {
        src:url, muted: audible !== i, onLoadedMetadata: loaded, onError: fail, 'aria-label': item.name,
        ref:(el: HTMLMediaElement | null) => { tracks.current[i] = el },
      }
      return <section key={item.id}>
        <header><b>{i ? 'B' : 'A'}</b><span title={item.name}>{item.name}</span>
          {timed && <button type="button" title={item.name} aria-label={t('试听','Listen to') + ' ' + item.name}
            aria-pressed={i === audible} onClick={() => setAudible(i === audible ? -1 : i)}>
            {i === audible ? <Volume2 size={16}/> : <VolumeX size={16}/>}</button>}
        </header>
        <div className="hbs-compare-media">
          {kind === 'scene' ? item.renderScene?.(() => {}) : kind === 'image' ? <img alt={item.name} src={url} onError={fail} />
            : kind === 'video' ? <video {...mediaProps} playsInline /> : <>
              <audio {...mediaProps} /><span>{i === audible ? t('当前音轨','Audible') : t('静音','Muted')}</span>
            </>}
        </div>
      </section>
    })}</div>
    {error && <div role="alert">{t('无法同时预览这两项，请分别打开查看。','Could not preview both items. Open them separately.')}</div>}
    {timed && <footer>
      <button type="button" disabled={!duration || error} aria-label={playing ? t('暂停','Pause') : t('同步播放','Play together')} onClick={() => void toggle()}>
        {playing ? <Pause size={18}/> : <Play size={18}/>}
      </button>
      <input type="range" min={0} max={duration} step="any" value={time} aria-label={t('对照时间','Comparison time')} disabled={!duration || error}
        onChange={e => { pause(); seek(e.target.valueAsNumber) }} />
      <span>{mediaTime(time,true)} / {mediaTime(duration)}</span>
    </footer>}
  </dialog>,document.body)
}

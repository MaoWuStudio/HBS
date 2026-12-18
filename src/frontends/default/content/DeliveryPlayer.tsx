// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import {
  Scan, Scissors, BetweenVerticalStart, Camera, Check, Ellipsis, ExternalLink, FolderOpen, MapPin, Maximize2,
  PanelRight, Pause, Play, Save, TextQuote, Volume2, VolumeX, X, AppWindow, Music2, Info,
} from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { captureDeliveryFrame, mediaTime, playDelivery, seekDelivery, useDeliveryPlayback, type DeliveryIdentity } from '@/features/chat/attachments/deliveryPlayback'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { FrameReview, VideoFrameMark, type FrozenFrame, type VideoReview } from '@/features/chat/attachments/FrameReview'
import { MediaEditDialog } from './MediaEditDialog'
import './DeliveryPlayer.css'

type Clip = { startSec: number; endSec: number }
type Menu = 'quotes' | 'files' | 'all'
type Preview = { url: string; identity: DeliveryIdentity }
type PlayerProps = {
  generation?: { label: string; click: () => void } | undefined
  name: string
  video: boolean
  visible: boolean
  sidePosition?: import('@/features/chat/attachments/deliveryPlayback').DeliveryPosition
  durationHint?: number
  poster?: string
  load: () => Promise<Preview | null>
  validate: (id: DeliveryIdentity) => Promise<boolean>
  quote?: (id: DeliveryIdentity, startSec: number, endSec?: number) => void
  reviewFrame?: VideoReview
  attach?: (png: string, time: number) => void
  openEditedCopy?: (relativePath: string) => void
  createCopy?: () => Promise<void>
  expand: () => void
} & ({
  openSide: (id?: DeliveryIdentity) => void
  fileAction: (action: 'default' | 'open-with' | 'reveal' | 'save-as') => void
  save?: never
} | {
  openSide?: (id?: DeliveryIdentity) => void
  fileAction?: never
  save: () => void
})

export function DeliveryPlayer({ name, video, visible, sidePosition, durationHint, poster, load, validate, quote, attach, reviewFrame, createCopy, openEditedCopy, expand, openSide, fileAction, save, generation }: PlayerProps) {
  const text = usePrototypeText()
  const { notify } = usePrototypeUi()
  const root = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const quoteButton = useRef<HTMLButtonElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const screen = useRef<HTMLButtonElement>(null)
  const startInput = useRef<HTMLInputElement>(null)
  const [media, setMedia] = useState<HTMLMediaElement | null>(null)
  const [preview, setPreview] = useState<Preview>()
  const [review, setReview] = useState<FrozenFrame>()
  const [editing, setEditing] = useState(false)
  const [converting, setConverting] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [interacting, setInteracting] = useState(false)
  const [awake, setAwake] = useState(false)
  const [menu, setMenu] = useState<Menu>()
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)
  const [muted, setMuted] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(durationHint ?? 0)
  const [ratio, setRatio] = useState(16 / 9)
  const [clip, setClip] = useState<Clip>()
  const beforeTrim = useRef(0)
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const action = useRef(0)
  const loader = useRef(load)
  loader.current = load
  useDeliveryPlayback(visible ? media : null, preview?.identity, sidePosition ? 'side' : 'chat', sidePosition)

  useEffect(() => {
    if (!visible || preview) return
    let active = true
    const request = () => {
      void loader.current().then(result => {
        if (!active) return
        if (result) setPreview(result)
        setFailed(!result)
      }).catch(() => { if (active) setFailed(true) })
    }
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); request() }
    }, { rootMargin: '240px' }) : null
    if (observer && root.current) observer.observe(root.current)
    else request()
    return () => { active = false; observer?.disconnect() }
  }, [visible, preview, retry])
  useEffect(() => {
    if (!visible) { setMenu(undefined); setEditing(false); setReview(undefined); if (media && !media.paused) media.pause() }
    return () => { action.current++; clearTimeout(idle.current) }
  }, [visible, media])
  const trimming = Boolean(clip)
  useEffect(() => { if (trimming) startInput.current?.focus({ preventScroll: true }) }, [trimming])

  const wake = () => {
    setAwake(true)
    clearTimeout(idle.current)
    if (media && !media.paused) idle.current = setTimeout(() => setAwake(false), 1900)
  }
  const dismiss = (focus = false) => {
    setMenu(undefined)
    if (focus) opener.current?.focus({ preventScroll: true })
  }
  const popup = (which: Menu) => {
    if (menu === which) { dismiss(true); return }
    action.current++
    if (media && which !== 'files') {
      media.pause()
      seekDelivery(media, media.currentTime)
      setTime(media.currentTime)
    }
    opener.current = which === 'quotes' ? quoteButton.current : moreButton.current
    setMenu(which)
    wake()
  }
  const run = async (fn: (el: HTMLMediaElement, id: DeliveryIdentity) => void) => {
    if (!media || !preview) return
    const token = ++action.current
    const valid = await validate(preview.identity)
    if (action.current !== token) return
    if (!valid) { media.pause(); setFailed(true); return }
    fn(media, preview.identity)
  }
  const editable = openEditedCopy && preview?.identity.source && preview.identity.revision && duration > 0 && !failed
  const editCopy = () => {
    dismiss()
    void run(el => { el.pause(); setEditing(true) })
  }
  const { runtimeLocale, locale } = useI18n()
  const rateLabel = (runtimeLocale ?? locale).startsWith('zh') ? '播放速度' : 'Playback speed'
  const editLabel = (runtimeLocale ?? locale).startsWith('zh') ? '编辑副本' : 'Edit a copy'
  const toggle = () => {
    if (menu) { dismiss(); return }
    if (!media) return
    if (!media.paused) { media.pause(); return }
    void run(el => {
      void playDelivery(el, clip).catch(error => {
        if (error?.name !== 'AbortError') notify(text('播放未开始，请再试一次'), 'error')
      })
    })
  }
  const begin = () => {
    if (!media || !duration) return
    dismiss()
    beforeTrim.current = media.currentTime
    const startSec = media.currentTime >= duration ? Math.max(0, duration - 2) : media.currentTime
    setClip({ startSec, endSec: Math.min(duration, startSec + 2) })
    seekDelivery(media, startSec)
  }
  const cancel = () => {
    if (!media) return
    action.current++
    media.pause()
    seekDelivery(media, beforeTrim.current)
    setClip(undefined)
    requestAnimationFrame(() => (screen.current ?? quoteButton.current)?.focus({ preventScroll: true }))
  }
  const adjust = (start: boolean, value: number) => {
    if (!clip || !media) return
    action.current++
    media.pause()
    const next = start ? Math.max(0, Math.min(value, clip.endSec - 0.01)) : Math.min(duration, Math.max(clip.startSec + 0.01, value))
    setClip(start ? { ...clip, startSec: next } : { ...clip, endSec: next })
    seekDelivery(media, next)
  }
  const insert = (frame: boolean | 'review' = false) => {
    if (!media) return
    media.pause()
    dismiss()
    const at = clip?.startSec ?? media.currentTime
    void run((el, id) => {
      if (frame && el instanceof HTMLVideoElement) {
        try {
          const png = captureDeliveryFrame(el)
          if (frame === 'review' && reviewFrame && id.revision) setReview(reviewFrame(id, png, el.currentTime))
          else attach?.(png, el.currentTime)
        } catch { notify(text('无法截取当前帧，请等待画面加载后重试'), 'error') }
      } else {
        quote?.(id, at, clip?.endSec)
        seekDelivery(el, at)
      }
      setClip(undefined)
      setAwake(false)
    })
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLSelectElement) return
    if (!menu && !clip && media && !event.ctrlKey && !event.altKey && !event.metaKey && !(event.target instanceof HTMLInputElement)
      && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
      event.preventDefault()
      event.stopPropagation()
      const step = event.shiftKey ? .1 : 5
      const next = Math.max(0, Math.min(duration, media.currentTime + (event.key === 'ArrowRight' ? step : -step)))
      seekDelivery(media, next)
      setTime(next)
      wake()
    } else if (event.key === 'Escape' && (menu || clip)) {
      event.preventDefault(); event.stopPropagation()
      if (menu) dismiss(true)
      else cancel()
    } else if (!clip && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      event.preventDefault(); event.stopPropagation(); popup('all')
    } else if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled')]
      const i = items.findIndex(button => button === document.activeElement)
      event.preventDefault(); event.stopPropagation()
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (i + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus()
    }
  }
  const events = {
    ref: setMedia, preload: 'metadata', src: preview?.url, 'aria-label': name,
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget
      // Chromium can successfully decode only the audio track of an unsupported MP4.
      if (media instanceof HTMLVideoElement && !media.videoWidth) { setFailed(true); return }
      if (Number.isFinite(media.duration)) setDuration(media.duration)
      if (media instanceof HTMLVideoElement && media.videoHeight) setRatio(media.videoWidth / media.videoHeight)
      setRate(media.playbackRate)
      setMuted(media.muted || !media.volume)
    },
    onPlay: () => { setPlaying(true); wake() },
    onPause: () => { setPlaying(false); wake() },
    onTimeUpdate: () => setTime(media?.currentTime ?? 0),
    onRateChange: (e: React.SyntheticEvent<HTMLMediaElement>) => setRate(e.currentTarget.playbackRate),
    onVolumeChange: () => setMuted(Boolean(media?.muted || !media?.volume)),
    onError: () => setFailed(true),
  }
  const playLabel = playing ? text('暂停') : clip ? text('试听片段') : text('播放')
  const sound = muted ? text('取消静音') : text('静音')
  const size = video ? { '--ratio': ratio, '--width': Math.min(568, 500 * ratio) + 'px' } as CSSProperties : undefined
  const play = <button type="button" aria-label={playLabel} data-hbs-tooltip={playLabel} onClick={toggle} disabled={!media}>
    {playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
  </button>
  return <>
  {visible && review && reviewFrame && <FrameReview frame={review} close={() => setReview(undefined)} />}
  {editing && visible && preview && openEditedCopy && <MediaEditDialog identity={preview.identity} url={preview.url}
    duration={duration} clip={clip} video={video} close={() => setEditing(false)} open={openEditedCopy} />}
  <div ref={root} className={`hbs-delivery ${video ? 'is-video' : 'is-audio'}`} style={size}
    role="group" aria-label={name} data-awake={awake || !!menu || !!clip || interacting} data-playing={playing}
    onPointerDown={event => {
      if (event.target instanceof HTMLInputElement) { setInteracting(true); event.target.setPointerCapture?.(event.pointerId) }
    }} onLostPointerCapture={() => { setInteracting(false); wake() }}
    onPointerEnter={wake} onPointerMove={wake} onPointerLeave={() => setAwake(false)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) dismiss() }}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); if (!clip) popup('all') }} onKeyDown={keyDown}>
    {preview && !failed && (video ? <video {...events} crossOrigin="anonymous" playsInline poster={poster} /> : <audio {...events} />)}
    {failed ? <div className="hbs-delivery-error" role="alert">
      <span>{text('无法播放此媒体')}</span>
      {createCopy && preview && <button type="button" disabled={converting} onClick={() => {
        setConverting(true)
        void createCopy().catch(error => notify(String(error), 'error')).finally(() => setConverting(false))
      }}>{converting ? text('正在转换…') : text('创建兼容副本')}</button>}
      <button type="button" onClick={() => { setFailed(false); setClip(undefined); setPreview(undefined); setRetry(count => count + 1) }}>{text('重试')}</button>
      {fileAction && openSide && <button type="button" onClick={() => openSide()}>{text('打开文件')}</button>}
    </div> : video ? <>
      <button type="button" ref={screen} className="hbs-delivery-screen" aria-label={playing ? text('暂停视频') : text('播放视频')} disabled={!media || !!clip} onClick={toggle}>
        {!playing && !clip && <span><Play fill="currentColor" /></span>}
      </button>
      <VideoFrameMark media={media} />
      <div className="hbs-delivery-shade" />
      {!!duration && <span className="hbs-delivery-badge">{time > 0 && time < duration && mediaTime(time) + ' / '}{mediaTime(duration)}</span>}
    </> : !clip && <span className="hbs-delivery-track"><Music2 />{name}</span>}
    {!clip && <div className="hbs-delivery-tools">
      {quote && !failed && <button type="button" ref={quoteButton} aria-haspopup="menu" aria-expanded={menu === 'quotes'} disabled={!preview}
        data-hbs-tooltip={text('引用到草稿')} aria-label={text('引用到草稿')} onClick={() => popup('quotes')}><TextQuote /></button>}
      {openSide && <button type="button" data-hbs-tooltip={text('侧栏打开')} aria-label={text('侧栏打开')} onClick={() => openSide(preview?.identity)}><PanelRight /></button>}
      {!failed && <button type="button" data-hbs-tooltip={text('放大预览')} aria-label={text('放大预览')} onClick={expand}><Maximize2 /></button>}
      <button type="button" ref={moreButton} aria-haspopup="menu" aria-expanded={menu === 'files' || menu === 'all'}
        data-hbs-tooltip={text('更多操作')} aria-label={text('更多操作')} onClick={() => popup('files')}><Ellipsis /></button>
      {menu && <AnchoredPopup key={menu} align="end" role="menu" aria-label={name} className="hbs-delivery-menu" initialFocus="button:enabled"
        style={{ minWidth: 184, top: 'calc(100% + 7px)' }} onDismiss={() => dismiss(true)}>
        {quote && !failed && preview && menu !== 'files' && <>
          <button type="button" role="menuitem" onClick={() => insert()}><MapPin />{text('引用此刻')}<small>{mediaTime(time, true)}</small></button>
          <button type="button" role="menuitem" disabled={!duration} onClick={begin}><BetweenVerticalStart />{text('选取片段')}</button>
          {video && reviewFrame && preview.identity.revision && <button type="button" role="menuitem" onClick={() => insert('review')}><Scan />{(runtimeLocale ?? locale).startsWith('zh') ? '框选画面并批注' : 'Annotate a region'}</button>}
          {video && attach && <button type="button" role="menuitem" onClick={() => insert(true)}><Camera />{text('截取当前帧')}</button>}
        </>}
        {menu !== 'quotes' && <>
          <div title={name}>{name}</div>
          {generation && <button type="button" role="menuitem" onClick={() => { dismiss(true); generation.click() }}><Info />{generation.label}</button>}
          {editable && <button type="button" role="menuitem" onClick={editCopy}><Scissors />{editLabel}</button>}
          {save && <button type="button" role="menuitem" onClick={() => { dismiss(true); save() }}><Save />{text('另存为…')}</button>}
          {fileAction && ([
            ['default', ExternalLink, text('用默认播放器打开')], ['open-with', AppWindow, text('打开方式…')],
            ['reveal', FolderOpen, text('在文件夹中显示')], ['save-as', Save, text('另存为…')],
          ] as const).map(([key, Icon, label]) => <button key={key} type="button" role="menuitem" onClick={() => { dismiss(true); fileAction(key) }}><Icon />{label}</button>)}
        </>}
      </AnchoredPopup>}
    </div>}
    {!failed && (clip ? <div className="hbs-delivery-trim">
      {play}
      <div className="hbs-delivery-range" style={{ '--begin': clip.startSec / duration * 100 + '%', '--end': clip.endSec / duration * 100 + '%' } as CSSProperties}>
        <span>{mediaTime(clip.startSec, true)}</span><span>{mediaTime(clip.endSec, true)}</span>
        <div />
        {[true, false].map(start => <input type="range" key={String(start)} ref={start ? startInput : undefined}
          aria-label={start ? text('片段起点') : text('片段终点')} min={0} max={duration} step={0.01}
          value={start ? clip.startSec : clip.endSec} aria-valuetext={mediaTime(start ? clip.startSec : clip.endSec, true)}
          onChange={event => adjust(start, event.target.valueAsNumber)} />)}
      </div>
      {editable && <button type="button" data-hbs-tooltip={editLabel} aria-label={editLabel} onClick={editCopy}><Scissors /></button>}
      <button type="button" className="hbs-delivery-apply" data-hbs-tooltip={text('将片段加入草稿')} aria-label={text('将片段加入草稿')} onClick={() => insert()}><Check /></button>
      <button type="button" data-hbs-tooltip={text('取消选段')} aria-label={text('取消选段')} onClick={cancel}><X /></button>
    </div> : <div className="hbs-delivery-bar">
      {play}
      <span>{mediaTime(time)} / {mediaTime(duration)}</span>
      <input type="range" aria-label={text('播放位置')} min={0} max={duration} step={0.01} value={time}
        aria-valuetext={mediaTime(time, true)} disabled={!duration || !media} style={{ '--progress': (duration ? time / duration * 100 : 0) + '%' } as CSSProperties}
        onChange={event => { if (media) seekDelivery(media, event.target.valueAsNumber); setTime(event.target.valueAsNumber) }} />
      <ThemedSelect value={rate} title={rateLabel} aria-label={rateLabel} disabled={!media}
        onChange={e => { if (media) media.playbackRate = Number(e.target.value) }}>
        {[...new Set([.25, .5, .75, 1, 1.25, 1.5, 1.75, 2, rate])].sort((a,b) => a-b)
          .map(speed => <option key={speed} value={speed}>{speed}×</option>)}
      </ThemedSelect>
      <button type="button" data-hbs-tooltip={sound} aria-label={sound} onClick={() => { if (media) { media.muted = media.volume > 0 && !media.muted; if (!media.volume) media.volume = 1 } }}>{muted ? <VolumeX /> : <Volume2 />}</button>
    </div>)}
  </div></>
}

// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './MinimalMediaPlayerBar.css'

export interface MinimalMediaMenuAction {
  readonly label: string
  readonly click: () => void
  readonly disabled?: boolean
}

export interface MinimalMediaSiblingsControl {
  readonly count: number
  readonly currentIndex: number
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly renderPopover?: (close: () => void) => ReactNode
}

const PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2] as const

function formatCompactClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${mins}:${String(secs).padStart(2, '0')}`
}

export function MinimalMediaPlayerBar({
  mediaElement,
  mediaKey,
  kind,
  variant,
  renderTimeline,
  awake = true,
  durationHint,
  mediaSummary,
  extraMenuActions,
  siblings,
  onExpand,
  expandLabel,
  isFullscreen = false,
  onMenuOpen,
}: {
  mediaElement: HTMLMediaElement | null
  mediaKey: string
  kind: 'video' | 'audio'
  variant: 'docked' | 'floating'
  renderTimeline?: (time: number, duration: number, onSeek: (seconds: number) => void) => ReactNode
  awake?: boolean
  durationHint?: number | null
  mediaSummary?: string
  extraMenuActions?: readonly MinimalMediaMenuAction[]
  siblings?: MinimalMediaSiblingsControl | null
  onExpand?: () => void
  expandLabel?: string
  isFullscreen?: boolean
  onMenuOpen?: () => void
}) {
  const uiText = usePrototypeText()
  const barRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuBtnRef = useRef<HTMLButtonElement>(null)
  const siblingBtnRef = useRef<HTMLButtonElement>(null)

  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState<number>(durationHint && durationHint > 0 ? durationHint : 0)
  const [scrubbing, setScrubbing] = useState(false)
  const [scrubTime, setScrubTime] = useState(0)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [loop, setLoop] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [siblingOpen, setSiblingOpen] = useState(false)
  const [volumeOpen, setVolumeOpen] = useState(false)
  const [volumeDragging, setVolumeDragging] = useState(false)

  useEffect(() => {
    setPlaying(false)
    setCurrentTime(0)
    setScrubbing(false)
    setScrubTime(0)
    setMenuOpen(false)
    setSiblingOpen(false)
    setVolumeOpen(false)
    setVolumeDragging(false)
    setDuration(durationHint && durationHint > 0 ? durationHint : 0)
  }, [mediaKey])

  useEffect(() => {
    if (durationHint && durationHint > 0) {
      setDuration((prev) => (prev > 0 ? prev : durationHint))
    }
  }, [durationHint])

  useEffect(() => {
    const el = mediaElement
    if (!el) return
    const syncAll = () => {
      setPlaying(!el.paused && !el.ended)
      if (Number.isFinite(el.currentTime)) setCurrentTime(el.currentTime)
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration)
      setVolume(Number.isFinite(el.volume) ? el.volume : 1)
      setMuted(Boolean(el.muted))
      setPlaybackRate(Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1)
      setLoop(Boolean(el.loop))
    }
    syncAll()
    const onPlay = () => setPlaying(true)
    const onPause = () => setPlaying(false)
    const onEnded = () => setPlaying(false)
    const onTime = () => {
      if (Number.isFinite(el.currentTime)) setCurrentTime(el.currentTime)
    }
    const onDuration = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration)
    }
    const onVolume = () => {
      setVolume(Number.isFinite(el.volume) ? el.volume : 1)
      setMuted(Boolean(el.muted))
    }
    const onRate = () => {
      setPlaybackRate(Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1)
    }
    el.addEventListener('loadedmetadata', syncAll)
    el.addEventListener('durationchange', onDuration)
    el.addEventListener('timeupdate', onTime)
    el.addEventListener('play', onPlay)
    el.addEventListener('pause', onPause)
    el.addEventListener('ended', onEnded)
    el.addEventListener('volumechange', onVolume)
    el.addEventListener('ratechange', onRate)
    return () => {
      el.removeEventListener('loadedmetadata', syncAll)
      el.removeEventListener('durationchange', onDuration)
      el.removeEventListener('timeupdate', onTime)
      el.removeEventListener('play', onPlay)
      el.removeEventListener('pause', onPause)
      el.removeEventListener('ended', onEnded)
      el.removeEventListener('volumechange', onVolume)
      el.removeEventListener('ratechange', onRate)
    }
  }, [mediaElement, mediaKey])

  // Lightweight roving-tabindex fallback for toolbar buttons when native focusgroup is unsupported.
  useEffect(() => {
    const bar = barRef.current
    if (!bar || (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype)) {
      return undefined
    }
    const getButtons = () => [...bar.querySelectorAll<HTMLButtonElement>('button.hbs-minimal-player__btn')]
      .filter((btn) => !btn.closest('.hbs-minimal-player__menu, .hbs-sibling-popover'))
    const buttons = getButtons()
    if (buttons.length === 0) return undefined
    buttons.forEach((btn, idx) => { btn.tabIndex = idx === 0 ? 0 : -1 })

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLButtonElement)) return
      const current = getButtons()
      if (!current.includes(target)) return
      current.forEach((btn) => { btn.tabIndex = btn === target ? 0 : -1 })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement) return
      if (!(event.target instanceof HTMLButtonElement)) return
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      const current = getButtons()
      const idx = current.indexOf(event.target)
      if (idx < 0) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      const nextIdx = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? current.length - 1
          : (idx + (event.key === 'ArrowRight' ? (rtl ? -1 : 1) : (rtl ? 1 : -1)) + current.length) % current.length
      event.preventDefault()
      event.stopPropagation()
      current[nextIdx]?.focus({ preventScroll: true })
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onKeyDown)
    }
  }, [mediaKey, Boolean(siblings && siblings.count > 1), Boolean(onExpand)])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target) || menuBtnRef.current?.contains(target)) return
      setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [menuOpen])

  const togglePlay = useCallback(() => {
    const el = mediaElement
    if (!el) return
    if (el.paused || el.ended) {
      void Promise.resolve(el.play()).catch(() => { /* Autoplay/test guard */ })
    } else {
      el.pause()
    }
  }, [mediaElement])

  const toggleMute = useCallback(() => {
    const el = mediaElement
    if (!el) return
    if (el.muted || el.volume === 0) {
      el.muted = false
      if (el.volume === 0) el.volume = 0.8
    } else {
      el.muted = true
    }
  }, [mediaElement])

  const handleSeek = useCallback((nextValue: number) => {
    const clamped = Math.max(0, Math.min(duration || 0, nextValue))
    setScrubTime(clamped)
    if (mediaElement && Number.isFinite(clamped)) {
      try { mediaElement.currentTime = clamped } catch { /* ignore unseekable */ }
      setCurrentTime(clamped)
    }
  }, [duration, mediaElement])

  const handleVolumeChange = useCallback((nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol))
    if (mediaElement) {
      mediaElement.volume = clamped
      mediaElement.muted = clamped === 0
    }
    setVolume(clamped)
    setMuted(clamped === 0)
  }, [mediaElement])

  const handleRateSelect = useCallback((rate: number) => {
    if (mediaElement) mediaElement.playbackRate = rate
    setPlaybackRate(rate)
    setMenuOpen(false)
    menuBtnRef.current?.focus({ preventScroll: true })
  }, [mediaElement])

  const handleToggleLoop = useCallback(() => {
    const next = !loop
    if (mediaElement) mediaElement.loop = next
    setLoop(next)
  }, [loop, mediaElement])

  const canPip = Boolean(
    kind === 'video'
    && typeof document !== 'undefined'
    && document.pictureInPictureEnabled
    && mediaElement instanceof HTMLVideoElement
    && typeof mediaElement.requestPictureInPicture === 'function',
  )

  const handlePip = useCallback(() => {
    if (!(mediaElement instanceof HTMLVideoElement)) return
    setMenuOpen(false)
    if (document.pictureInPictureElement === mediaElement && typeof document.exitPictureInPicture === 'function') {
      void document.exitPictureInPicture().catch(() => {})
    } else if (typeof mediaElement.requestPictureInPicture === 'function') {
      void mediaElement.requestPictureInPicture().catch(() => {})
    }
  }, [mediaElement])

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      menuBtnRef.current?.focus({ preventScroll: true })
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : currentIdx < 0
          ? 0
          : (currentIdx + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    items[nextIdx]?.focus({ preventScroll: true })
  }

  const effectiveDuration = duration > 0 ? duration : 0
  const displayTime = scrubbing ? scrubTime : Math.min(currentTime, effectiveDuration || currentTime)
  const safeMax = effectiveDuration > 0 ? effectiveDuration : 100
  const effectiveVolume = muted ? 0 : volume
  const curLabel = formatCompactClock(displayTime)
  const durLabel = formatCompactClock(effectiveDuration)
  const hasSiblings = Boolean(siblings && siblings.count > 1)
  const barVisible = variant === 'docked' || !playing || awake || scrubbing || menuOpen || siblingOpen || volumeOpen || volumeDragging

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={uiText('媒体播放控制')}
      className={`hbs-minimal-player hbs-minimal-player--${variant}`}
      data-visible={barVisible ? '1' : '0'}
      onClick={(event) => event.stopPropagation()}
      {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
    >
      <div role="group" aria-label={uiText('播放与切换')} className="hbs-minimal-player__group">
        {hasSiblings && siblings && (
          <button
            type="button"
            className="hbs-minimal-player__btn hbs-minimal-player__btn--icon hbs-minimal-player__btn--step"
            aria-label={uiText('上一项')}
            data-hbs-tooltip={uiText('上一项')} data-hbs-tooltip-shortcut="["
            onClick={siblings.onPrev}
          >
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="19 20 9 12 19 4 19 20" />
              <line x1="5" y1="19" x2="5" y2="5" />
            </svg>
          </button>
        )}

        <button
          type="button"
          className="hbs-minimal-player__btn hbs-minimal-player__btn--icon"
          aria-label={playing ? uiText('暂停') : uiText('播放')}
          data-hbs-tooltip={playing ? uiText('暂停') : uiText('播放')} data-hbs-tooltip-shortcut="Space"
          onClick={togglePlay}
        >
          {playing ? (
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="8" y1="5" x2="8" y2="19" />
              <line x1="16" y1="5" x2="16" y2="19" />
            </svg>
          ) : (
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="7 4 20 12 7 20 7 4" />
            </svg>
          )}
        </button>

        {hasSiblings && siblings && (
          <button
            type="button"
            className="hbs-minimal-player__btn hbs-minimal-player__btn--icon hbs-minimal-player__btn--step"
            aria-label={uiText('下一项')}
            data-hbs-tooltip={uiText('下一项')} data-hbs-tooltip-shortcut="]"
            onClick={siblings.onNext}
          >
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="5 4 15 12 5 20 5 4" />
              <line x1="19" y1="5" x2="19" y2="19" />
            </svg>
          </button>
        )}
      </div>

      {renderTimeline?.(displayTime, effectiveDuration, setCurrentTime) ?? <div className="hbs-minimal-player__scrub">
        <input
          type="range"
          className="hbs-minimal-player__range"
          aria-label={uiText('播放进度')}
          aria-valuetext={`${curLabel} / ${durLabel}`}
          min={0}
          max={safeMax}
          step={0.1}
          value={effectiveDuration > 0 ? Math.min(displayTime, safeMax) : 0}
          disabled={effectiveDuration <= 0}
          style={{
            '--attr-min': 0,
            '--attr-max': safeMax,
            '--control-value': effectiveDuration > 0 ? Math.min(displayTime, safeMax) : 0,
          } as CSSProperties}
          onPointerDown={() => setScrubbing(true)}
          onPointerUp={() => setScrubbing(false)}
          onPointerCancel={() => setScrubbing(false)}
          onBlur={() => setScrubbing(false)}
          onKeyDown={(event) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
              event.stopPropagation()
            }
          }}
          onChange={(event) => handleSeek(Number(event.currentTarget.value))}
        />
      </div>}

      <span className="hbs-minimal-player__time">
        {curLabel} / {durLabel}
      </span>

      <div role="group" aria-label={uiText('音量与选项')} className="hbs-minimal-player__group">
        {hasSiblings && siblings && (
          <div className="hbs-minimal-player__anchor">
            <button
              ref={siblingBtnRef}
              type="button"
              className="hbs-minimal-player__btn hbs-minimal-player__count"
              aria-label={uiText('同目录媒体导航')}
              aria-expanded={siblingOpen}
              data-hbs-tooltip={uiText('同目录媒体列表')}
              onClick={() => {
                setMenuOpen(false)
                setVolumeOpen(false)
                setSiblingOpen((open) => !open)
              }}
            >
              {siblings.currentIndex + 1} / {siblings.count}
            </button>
            {siblingOpen && siblings.renderPopover?.(() => {
              setSiblingOpen(false)
              siblingBtnRef.current?.focus({ preventScroll: true })
            })}
          </div>
        )}

        <div
          className="hbs-minimal-player__volume"
          data-open={volumeOpen || volumeDragging ? '1' : undefined}
          onPointerEnter={() => setVolumeOpen(true)}
          onPointerLeave={() => { if (!volumeDragging) setVolumeOpen(false) }}
          onWheel={(event) => {
            event.preventDefault()
            event.stopPropagation()
            handleVolumeChange((muted ? 0 : volume) + (event.deltaY < 0 ? 0.05 : -0.05))
          }}
        >
          <button
            type="button"
            className="hbs-minimal-player__btn hbs-minimal-player__btn--icon"
            aria-label={uiText('静音')}
            aria-pressed={Boolean(muted || volume === 0)}
            data-hbs-tooltip={muted || volume === 0 ? uiText('取消静音') : uiText('静音')} data-hbs-tooltip-shortcut="M"
            onClick={toggleMute}
          >
            {muted || volume === 0 ? (
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <line x1="23" y1="9" x2="17" y2="15" />
                <line x1="17" y1="9" x2="23" y2="15" />
              </svg>
            ) : (
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                {volume > 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
              </svg>
            )}
          </button>
          <div className="hbs-minimal-player__volume-pop">
            <span className="hbs-minimal-player__volume-pct" aria-hidden="true">
              {Math.round(effectiveVolume * 100)}%
            </span>
            <div className="hbs-minimal-player__volume-track-box">
              <input
                type="range"
                className="hbs-minimal-player__range hbs-minimal-player__volume-range"
                aria-label={uiText('音量')}
                aria-valuetext={`${Math.round(effectiveVolume * 100)}%`}
                min={0}
                max={1}
                step={0.02}
                value={effectiveVolume}
                style={{
                  '--attr-min': 0,
                  '--attr-max': 1,
                  '--control-value': effectiveVolume,
                } as CSSProperties}
                onPointerDown={() => setVolumeDragging(true)}
                onPointerUp={() => setVolumeDragging(false)}
                onPointerCancel={() => setVolumeDragging(false)}
                onBlur={() => setVolumeDragging(false)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    setVolumeOpen(false)
                    return
                  }
                  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
                    event.stopPropagation()
                  }
                }}
                onChange={(event) => handleVolumeChange(Number(event.currentTarget.value))}
              />
            </div>
          </div>
        </div>

        <div className="hbs-minimal-player__anchor">
          <button
            ref={menuBtnRef}
            type="button"
            className="hbs-minimal-player__btn hbs-minimal-player__btn--icon"
            aria-label={uiText('播放选项')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-hbs-tooltip={uiText('播放选项')}
            onClick={() => {
              setSiblingOpen(false)
              setVolumeOpen(false)
              setMenuOpen((open) => {
                const next = !open
                if (next) onMenuOpen?.()
                return next
              })
            }}
          >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="1.75" />
              <circle cx="12" cy="12" r="1.75" />
              <circle cx="19" cy="12" r="1.75" />
            </svg>
          </button>

          {menuOpen && (
            <div
              ref={menuRef}
              className="hbs-minimal-player__menu"
              role="menu"
              aria-label={uiText('播放选项')}
              onKeyDown={handleMenuKeyDown}
            >
              {mediaSummary && (
                <>
                  <div className="hbs-minimal-player__menu-summary" title={mediaSummary}>
                    {mediaSummary}
                  </div>
                  <hr className="hbs-minimal-player__menu-sep" />
                </>
              )}

              <div role="group" aria-label={uiText('播放倍速')}>
                <div className="hbs-minimal-player__menu-label">{uiText('播放倍速')}</div>
                {PLAYBACK_RATES.map((rate) => {
                  const checked = Math.abs(playbackRate - rate) < 0.01
                  return (
                    <button
                      key={rate}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      className="hbs-minimal-player__menu-item"
                      onClick={() => handleRateSelect(rate)}
                    >
                      <span>{rate === 1 ? uiText('正常 (1.0×)') : `${rate}×`}</span>
                    </button>
                  )
                })}
              </div>

              <hr className="hbs-minimal-player__menu-sep" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={loop}
                className="hbs-minimal-player__menu-item"
                onClick={handleToggleLoop}
              >
                <span>{uiText('循环播放')}</span>
              </button>

              {canPip && (
                <button
                  type="button"
                  role="menuitem"
                  className="hbs-minimal-player__menu-item"
                  onClick={handlePip}
                >
                  <span>{uiText('画中画')}</span>
                </button>
              )}

              {extraMenuActions && extraMenuActions.length > 0 && (
                <>
                  <hr className="hbs-minimal-player__menu-sep" />
                  {extraMenuActions.map((action, idx) => (
                    <button
                      key={`${action.label}:${idx}`}
                      type="button"
                      role="menuitem"
                      disabled={action.disabled}
                      className="hbs-minimal-player__menu-item"
                      onClick={() => {
                        setMenuOpen(false)
                        action.click()
                      }}
                    >
                      <span>{action.label}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        {onExpand && (
          <button
            type="button"
            className="hbs-minimal-player__btn hbs-minimal-player__btn--icon"
            aria-label={expandLabel ?? uiText('全屏')}
            data-hbs-tooltip={expandLabel ?? uiText('全屏')}
            onClick={onExpand}
          >
            {isFullscreen ? (
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 3v3a2 2 0 0 1-2 2H3" />
                <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
                <path d="M3 16h3a2 2 0 0 1 2 2v3" />
                <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
              </svg>
            ) : (
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 3h6v6" />
                <path d="M9 21H3v-6" />
                <path d="m21 3-7 7" />
                <path d="m3 21 7-7" />
              </svg>
            )}
          </button>
        )}
      </div>
    </div>
  )
}

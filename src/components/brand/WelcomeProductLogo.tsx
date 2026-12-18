// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from 'react'
import { ProductLogo } from './ProductLogo'
import './WelcomeProductLogo.css'

const DURATION_MS = 1300
type Phase = 'intro' | 'replay' | 'idle' | 'static'

function motionPreference() {
  // jsdom can expose getContext without implementing a 2D context.
  if (typeof window === 'undefined' || typeof CanvasRenderingContext2D === 'undefined'
    || typeof window.requestAnimationFrame !== 'function' || typeof window.cancelAnimationFrame !== 'function') return null
  try { return window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null }
  catch { return null }
}

interface WelcomeProductLogoProps {
  playOnMount: boolean
  className: string
  replayLabel: string
  onIntroTime: (elapsedMs: number) => void
}

export function WelcomeProductLogo({ playOnMount, className, replayLabel, onIntroTime }: WelcomeProductLogoProps) {
  const [media] = useState(motionPreference)
  const [phase, setPhase] = useState<Phase>(() => !media || media.matches ? 'static' : playOnMount ? 'intro' : 'idle')
  const host = useRef<HTMLSpanElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const playing = phase === 'intro' || phase === 'replay'
  const canReplay = phase === 'idle'

  useLayoutEffect(() => {
    if (!media) return
    const changed = () => setPhase(media.matches ? 'static' : 'idle')
    media.addEventListener?.('change', changed)
    return () => media.removeEventListener?.('change', changed)
  }, [media])

  useLayoutEffect(() => {
    if (!playing || !host.current || !canvas.current) return
    const mark = host.current, target = canvas.current
    const controller = new AbortController()
    let frame: number | undefined
    const fallback = () => { if (!controller.signal.aborted) setPhase('static') }
    const start = async () => {
      if (!media || media.matches) { fallback(); return }
      const size = Math.max(1, Math.round(mark.getBoundingClientRect().width * (window.devicePixelRatio || 1)))
      target.width = target.height = size
      const context = target.getContext('2d')
      if (!context) { fallback(); return }
      const { createProductLogoOpening } = await import('./productLogoOpening')
      if (controller.signal.aborted) return
      const draw = await createProductLogoOpening(context, controller.signal)
      if (controller.signal.aborted) return
      draw(0)
      mark.style.setProperty('--welcome-mark-ms', '0')
      const started = performance.now()
      const tick = () => {
        frame = undefined
        if (controller.signal.aborted) return
        try {
          const elapsed = Math.min(DURATION_MS, performance.now() - started)
          draw(elapsed)
          mark.style.setProperty('--welcome-mark-ms', String(elapsed))
          if (phase === 'intro') onIntroTime(elapsed)
          if (elapsed < DURATION_MS) frame = requestAnimationFrame(tick)
          else setPhase('idle')
        } catch { fallback() }
      }
      frame = requestAnimationFrame(tick)
    }
    void start().catch(fallback)
    return () => {
      controller.abort()
      if (frame !== undefined) cancelAnimationFrame(frame)
      mark.style.removeProperty('--welcome-mark-ms')
    }
  }, [media, onIntroTime, phase, playing])

  const replay = () => { if (media && !media.matches) setPhase('replay') }
  return <span ref={host} className={`product-welcome-logo ${className}`} data-playback={playing ? phase : undefined}
    role={canReplay ? 'button' : undefined} tabIndex={canReplay ? 0 : undefined}
    aria-label={canReplay ? replayLabel : undefined} onClick={canReplay ? replay : undefined}
    onKeyDown={canReplay ? event => {
      if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        replay()
      }
    } : undefined}>
    <ProductLogo decorative size={128} />
    {playing && <canvas ref={canvas} aria-hidden="true" />}
  </span>
}

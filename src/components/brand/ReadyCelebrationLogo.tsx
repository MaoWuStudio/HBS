// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from 'react'
import { ProductLogo } from './ProductLogo'
import './ReadyCelebrationLogo.css'

const CELEBRATION_STAGE_SCALE = 1.75
type Phase = 'playing' | 'static'

function motionPreference() {
  if (typeof window === 'undefined' || typeof CanvasRenderingContext2D === 'undefined'
    || typeof window.requestAnimationFrame !== 'function' || typeof window.cancelAnimationFrame !== 'function') return null
  try { return window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null }
  catch { return null }
}

interface ReadyCelebrationLogoProps {
  className: string
  replayLabel: string
}

export function ReadyCelebrationLogo({ className, replayLabel }: ReadyCelebrationLogoProps) {
  const [media] = useState(motionPreference)
  const [phase, setPhase] = useState<Phase>(() => !media || media.matches ? 'static' : 'playing')
  const [ready, setReady] = useState(false)
  const host = useRef<HTMLSpanElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const elapsedRef = useRef(0)
  const surgesRef = useRef<number[]>([0])
  const playing = phase === 'playing'
  const canBurstAgain = playing && ready

  useLayoutEffect(() => {
    if (!media) return
    const changed = () => {
      if (media.matches) {
        setReady(false)
        setPhase('static')
      } else {
        elapsedRef.current = 0
        setPhase('playing')
      }
    }
    media.addEventListener?.('change', changed)
    return () => media.removeEventListener?.('change', changed)
  }, [media])

  useLayoutEffect(() => {
    if (!playing || !host.current || !canvas.current) return
    const mark = host.current
    const target = canvas.current
    const controller = new AbortController()
    let frame: number | undefined
    let previous = 0
    let drawFn: ((elapsedMs: number, surges?: readonly number[]) => void) | null = null
    elapsedRef.current = 0
    surgesRef.current = [0]

    const stop = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      previous = 0
    }
    const fallback = () => {
      if (controller.signal.aborted) return
      stop()
      setReady(false)
      setPhase('static')
    }
    const allowed = () => !controller.signal.aborted && !document.hidden && Boolean(media && !media.matches)
    const tick = (now: number) => {
      frame = undefined
      if (!allowed() || !drawFn) { previous = 0; return }
      try {
        if (previous) elapsedRef.current += Math.min(80, Math.max(0, now - previous))
        previous = now
        drawFn(elapsedRef.current, surgesRef.current)
        frame = requestAnimationFrame(tick)
      } catch { fallback() }
    }
    const schedule = () => {
      if (allowed() && drawFn && frame === undefined) frame = requestAnimationFrame(tick)
    }
    const onVisibility = () => {
      if (document.hidden) stop()
      else schedule()
    }
    document.addEventListener('visibilitychange', onVisibility)

    const start = async () => {
      if (!media || media.matches) { fallback(); return }
      const rectWidth = mark.getBoundingClientRect().width || 128
      const dpr = window.devicePixelRatio || 1
      const size = Math.max(1, Math.round(rectWidth * CELEBRATION_STAGE_SCALE * dpr))
      target.width = target.height = size
      const context = target.getContext('2d')
      if (!context) { fallback(); return }
      const { createProductLogoCelebration } = await import('./productLogoCelebration')
      if (controller.signal.aborted) return
      const draw = await createProductLogoCelebration(context, controller.signal)
      if (controller.signal.aborted) return
      drawFn = draw
      draw(0, surgesRef.current)
      setReady(true)
      schedule()
    }
    void start().catch(fallback)
    return () => {
      controller.abort()
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [media, playing])

  const triggerBurst = () => {
    if (!media || media.matches) return
    const now = elapsedRef.current
    const recent = surgesRef.current.filter(time => now - time < 5500)
    surgesRef.current = [...recent.slice(-2), now]
  }

  return (
    <span
      ref={host}
      className={`product-ready-logo ${className}`}
      data-playing={playing ? 'true' : undefined}
      data-ready={ready ? 'true' : undefined}
      role={canBurstAgain ? 'button' : undefined}
      tabIndex={canBurstAgain ? 0 : undefined}
      aria-label={canBurstAgain ? replayLabel : undefined}
      onClick={canBurstAgain ? triggerBurst : undefined}
      onKeyDown={canBurstAgain ? event => {
        if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          triggerBurst()
        }
      } : undefined}
    >
      <ProductLogo decorative size={128} />
      {playing && <canvas ref={canvas} aria-hidden="true" />}
    </span>
  )
}

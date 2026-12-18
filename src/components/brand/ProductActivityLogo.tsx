// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { ProductLogo } from './ProductLogo'
import './ProductActivityLogo.css'

interface ProductActivityLogoProps {
  active: boolean
  size?: number
  variant?: 'mark' | 'inverse'
  decorative?: boolean
  alt?: string
  className?: string
  /** Enables idle replay. The accessible label is not displayed as a tooltip. */
  replayLabel?: string
}

type Motion = Awaited<ReturnType<typeof import('./productLogoMotion')['createProductLogoMotion']>>
const IDLE_REPLAY_SECONDS = 3

/** The static product mark remains the accessible and load-failure fallback. */
export function ProductActivityLogo({ active, size = 28, variant = 'mark', decorative = false, alt = '鸿宝书', className, replayLabel }: ProductActivityLogoProps) {
  const root = useRef<HTMLSpanElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const motion = useRef<Motion | null>(null)
  const inverse = useRef(variant === 'inverse')
  const elapsed = useRef(.22)
  const [ready, setReady] = useState(false)
  const [replaying, setReplaying] = useState(false)
  const automatic = useRef(active)
  const playing = active || replaying

  useEffect(() => {
    automatic.current = active
    if (active) setReplaying(false)
  }, [active])

  useEffect(() => {
    inverse.current = variant === 'inverse'
    motion.current?.draw(elapsed.current, inverse.current)
  }, [variant])

  useEffect(() => {
    setReady(false)
    if (!playing || !canvas.current || !root.current) return
    const target = canvas.current
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let disposed = false, frame = 0, previous = 0, generation = 0, pixels = 0, pendingSize = 0
    let preparation: AbortController | undefined
    let intersects = typeof IntersectionObserver === 'undefined'
    elapsed.current = .22
    const allowed = () => !disposed && intersects && !document.hidden && !reduced.matches
    const stop = () => { if (frame) cancelAnimationFrame(frame); frame = 0; previous = 0 }
    const tick = (time: number) => {
      frame = 0
      if (!allowed() || !motion.current) { previous = 0; return }
      if (previous) elapsed.current += Math.min(80, time - previous) / 1000
      previous = time
      if (!automatic.current && elapsed.current >= .22 + IDLE_REPLAY_SECONDS) { setReplaying(false); return }
      motion.current.draw(elapsed.current, inverse.current)
      frame = requestAnimationFrame(tick)
    }
    const schedule = () => { if (allowed() && motion.current && !frame) frame = requestAnimationFrame(tick) }
    const start = () => {
      if (!allowed()) { stop(); return }
      // Small marks retain dry-brush edges through supersampling, without running
      // the preview's 1024px drawing buffers for a 28px activity icon.
      const nextSize = Math.max(1, Math.ceil(size * Math.max(3, window.devicePixelRatio || 1)))
      if (motion.current && pixels === nextSize) { schedule(); return }
      if (pendingSize === nextSize) return
      stop(); setReady(false); pendingSize = nextSize
      const revision = ++generation
      preparation?.abort()
      const controller = preparation = new AbortController()
      const failed = (error: unknown) => {
        if (disposed || revision !== generation) return
        stop(); pendingSize = 0; motion.current = null; setReady(false); setReplaying(false)
        console.warn('[ProductActivityLogo] Animation unavailable; using the product mark.', error)
      }
      void import('./productLogoMotionClient')
        .then((module) => module.createActivityMotion(target, nextSize, { seconds: elapsed.current, inverse: inverse.current }, controller.signal, failed))
        .then((renderer) => {
          if (disposed || revision !== generation) return
          pendingSize = 0; pixels = nextSize; motion.current = renderer
          renderer.draw(elapsed.current, inverse.current)
          setReady(true); schedule()
        })
        .catch(failed)
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      intersects = entries[0].isIntersecting
      start()
    })
    observer?.observe(root.current)
    reduced.addEventListener('change', start)
    document.addEventListener('visibilitychange', start)
    window.addEventListener('resize', start)
    start()
    return () => {
      disposed = true; generation++; preparation?.abort(); stop(); observer?.disconnect(); motion.current = null
      reduced.removeEventListener('change', start)
      document.removeEventListener('visibilitychange', start)
      window.removeEventListener('resize', start)
    }
  }, [playing, size])

  const replay = () => {
    if (active || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    elapsed.current = .22
    setReplaying(true)
  }
  return <span ref={root} className={['product-activity-logo', className].filter(Boolean).join(' ')} style={{ width: size, height: size }} data-playing={playing} data-ready={ready}>
    <ProductLogo size={size} variant={variant} decorative={decorative} alt={alt} />
    <canvas ref={canvas} aria-hidden="true" />
    {replayLabel && <button type="button" className="product-activity-logo-replay" aria-label={replayLabel} disabled={active} onClick={replay} />}
  </span>
}

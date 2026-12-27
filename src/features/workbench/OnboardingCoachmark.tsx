// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import './OnboardingCoachmark.css'

export type OnboardingCoachmarkPlacement = 'top' | 'right' | 'left'

export interface OnboardingCoachmarkProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  placement: OnboardingCoachmarkPlacement | 'inline'
  message: string
  dismissLabel: string
  coachmarkId: 'agent-config' | 'prompt-prediction' | 'model-tuning'
  onDismiss: () => void
}

interface PositionedCoords {
  left: number
  top: number
  arrowOffset: number
  effectivePlacement: OnboardingCoachmarkPlacement
}

const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 10

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

export function OnboardingCoachmark({
  open,
  anchorRef,
  placement,
  message,
  dismissLabel,
  coachmarkId,
  onDismiss,
}: OnboardingCoachmarkProps) {
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<PositionedCoords | null>(null)

  useLayoutEffect(() => {
    if (!open || placement === 'inline') {
      setCoords(null)
      return
    }
    const updatePosition = () => {
      const anchor = anchorRef.current
      const bubble = bubbleRef.current
      if (!anchor || !bubble || !anchor.isConnected) return
      const target = anchor.getBoundingClientRect()
      const box = bubble.getBoundingClientRect()
      const viewportWidth = window.innerWidth || 1280
      const viewportHeight = window.innerHeight || 800

      let effectivePlacement: OnboardingCoachmarkPlacement = placement
      let left = VIEWPORT_MARGIN
      let top = VIEWPORT_MARGIN
      let arrowOffset = 18

      if (placement === 'right' || placement === 'left') {
        const rightLeft = target.right + ANCHOR_GAP
        const leftLeft = target.left - box.width - ANCHOR_GAP
        if (placement === 'right') {
          if (rightLeft + box.width <= viewportWidth - VIEWPORT_MARGIN || leftLeft < VIEWPORT_MARGIN) {
            effectivePlacement = 'right'
            left = clamp(rightLeft, VIEWPORT_MARGIN, viewportWidth - box.width - VIEWPORT_MARGIN)
          } else {
            effectivePlacement = 'left'
            left = clamp(leftLeft, VIEWPORT_MARGIN, viewportWidth - box.width - VIEWPORT_MARGIN)
          }
        } else if (leftLeft >= VIEWPORT_MARGIN || rightLeft + box.width > viewportWidth - VIEWPORT_MARGIN) {
          effectivePlacement = 'left'
          left = clamp(leftLeft, VIEWPORT_MARGIN, viewportWidth - box.width - VIEWPORT_MARGIN)
        } else {
          effectivePlacement = 'right'
          left = clamp(rightLeft, VIEWPORT_MARGIN, viewportWidth - box.width - VIEWPORT_MARGIN)
        }
        const targetCenterY = target.top + target.height / 2
        top = clamp(targetCenterY - box.height / 2, VIEWPORT_MARGIN, viewportHeight - box.height - VIEWPORT_MARGIN)
        arrowOffset = clamp(targetCenterY - top, 12, Math.max(12, box.height - 12))
      } else {
        effectivePlacement = 'top'
        const targetCenterX = target.left + target.width / 2
        left = clamp(targetCenterX - box.width / 2, VIEWPORT_MARGIN, viewportWidth - box.width - VIEWPORT_MARGIN)
        top = clamp(target.top - box.height - ANCHOR_GAP, VIEWPORT_MARGIN, viewportHeight - box.height - VIEWPORT_MARGIN)
        arrowOffset = clamp(targetCenterX - left, 14, Math.max(14, box.width - 14))
      }

      setCoords((previous) => (
        previous
        && previous.left === left
        && previous.top === top
        && previous.arrowOffset === arrowOffset
        && previous.effectivePlacement === effectivePlacement
          ? previous
          : { left, top, arrowOffset, effectivePlacement }
      ))
    }

    updatePosition()
    const rafId = window.requestAnimationFrame(updatePosition)
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updatePosition)
    if (anchorRef.current) resizeObserver?.observe(anchorRef.current)
    if (bubbleRef.current) resizeObserver?.observe(bubbleRef.current)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [anchorRef, message, open, placement])

  if (!open || typeof document === 'undefined') return null

  const activePlacement = coords?.effectivePlacement ?? placement
  const style: CSSProperties = coords
    ? {
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        '--hbs-coachmark-arrow': `${coords.arrowOffset}px`,
      } as CSSProperties
    : {
        left: '-9999px',
        top: '-9999px',
        visibility: 'hidden',
      }

  const bubble = (
    <div
      ref={bubbleRef}
      role="status"
      aria-live="polite"
      className="hbs-onboarding-coachmark"
      data-onboarding-coachmark={coachmarkId}
      data-placement={activePlacement}
      style={placement === 'inline' ? undefined : style}
      onMouseDown={(event) => {
        // Keep composer focus intact when dismissing the bubble.
        event.preventDefault()
      }}
    >
      <span className="hbs-onboarding-coachmark__dot" aria-hidden="true" />
      <span className="hbs-onboarding-coachmark__text">{message}</span>
      <button
        type="button"
        className="hbs-onboarding-coachmark__close"
        aria-label={dismissLabel}
        data-hbs-tooltip={dismissLabel}
        onClick={onDismiss}
      >
        <X size={12} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  )
  return placement === 'inline' ? bubble : createPortal(bubble, document.body)
}

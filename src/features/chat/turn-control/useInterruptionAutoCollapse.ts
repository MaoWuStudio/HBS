// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type RefObject } from 'react'

const COLLAPSE_AFTER_MS = 60_000
const COUNTDOWN_AFTER_MS = 30_000

/** Display-only idleness. Never resolves a question or makes an approval decision. */
export function useInterruptionAutoCollapse(
  root: RefObject<HTMLDivElement | null>,
  expanded: boolean,
  protectedState: boolean,
  collapse: () => void,
) {
  const [remaining, setRemaining] = useState<number | null>(null)
  const collapseRef = useRef(collapse)
  collapseRef.current = collapse
  useEffect(() => {
    const card = root.current
    setRemaining(null)
    if (!expanded || !card || protectedState) return
    let lastActivity = Date.now()
    let hovered = card.matches(':hover')
    let composing = false
    const protectedNow = () => hovered || composing || card.contains(document.activeElement) || document.hidden
    const reset = () => { lastActivity = Date.now(); setRemaining(null) }
    const enter = () => { hovered = true; reset() }
    const leave = () => { hovered = false; reset() }
    const startComposition = () => { composing = true; reset() }
    const endComposition = () => { composing = false; reset() }
    const events = ['focusin', 'focusout', 'keydown', 'pointerdown', 'input', 'scroll'] as const
    for (const event of events) card.addEventListener(event, reset, true)
    card.addEventListener('pointerenter', enter)
    card.addEventListener('pointerleave', leave)
    card.addEventListener('compositionstart', startComposition)
    card.addEventListener('compositionend', endComposition)
    document.addEventListener('visibilitychange', reset)
    const timer = window.setInterval(() => {
      if (protectedNow()) { reset(); return }
      const idle = Date.now() - lastActivity
      if (idle >= COLLAPSE_AFTER_MS) { window.clearInterval(timer); collapseRef.current(); return }
      setRemaining(idle >= COUNTDOWN_AFTER_MS ? Math.ceil((COLLAPSE_AFTER_MS - idle) / 1000) : null)
    }, 1000)
    return () => {
      window.clearInterval(timer)
      for (const event of events) card.removeEventListener(event, reset, true)
      card.removeEventListener('pointerenter', enter)
      card.removeEventListener('pointerleave', leave)
      card.removeEventListener('compositionstart', startComposition)
      card.removeEventListener('compositionend', endComposition)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [root, expanded, protectedState])
  return expanded && !protectedState ? remaining : null
}

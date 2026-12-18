// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'

/**
 * Resets transient drag-hover state across all drag termination paths:
 * - Capture-phase `drop` and `dragend` on `window` (deferred one microtask so the
 *   target's synchronous `onDrop` handler reads current state first, while never
 *   being blocked by child `event.stopPropagation()` in bubble phase).
 * - `blur` on `window` and capture-phase `Escape` `keydown`.
 * - First `mousemove` with `event.buttons === 0` (recovers if an external OS Explorer
 *   drag was cancelled outside window focus without dispatching `dragleave`).
 */
export function hasDroppedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  if ((dataTransfer.files?.length ?? 0) > 0) return true
  return Array.from(dataTransfer.types ?? []).includes('Files')
}

export function useGlobalDragReset(active: boolean, onReset: () => void): void {
  const resetRef = useRef(onReset)
  resetRef.current = onReset

  useEffect(() => {
    if (!active) return
    let scheduled = false
    const scheduleReset = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        resetRef.current()
      })
    }
    const resetNow = () => {
      resetRef.current()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') resetNow()
    }
    const handleMouseMove = (event: MouseEvent) => {
      if (event.buttons === 0) resetNow()
    }

    window.addEventListener('drop', scheduleReset, true)
    window.addEventListener('dragend', scheduleReset, true)
    window.addEventListener('blur', resetNow)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('mousemove', handleMouseMove, { passive: true })

    return () => {
      window.removeEventListener('drop', scheduleReset, true)
      window.removeEventListener('dragend', scheduleReset, true)
      window.removeEventListener('blur', resetNow)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('mousemove', handleMouseMove)
    }
  }, [active])
}

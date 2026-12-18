// SPDX-License-Identifier: MPL-2.0
/** Coalesce display-only task reads at a paint boundary. Execution and controls
 * stay with their Host owners; a hidden window catches up when it is shown. */
export function observeTaskSnapshotRefresh(refresh: () => Promise<void>) {
  let frame: number | undefined
  let active = true
  const cancel = () => {
    const pending = frame !== undefined
    if (frame !== undefined) window.cancelAnimationFrame(frame)
    frame = undefined
    return pending
  }
  const now = () => {
    cancel()
    if (active && !document.hidden) void refresh()
  }
  const schedule = () => {
    if (!active || document.hidden || frame !== undefined) return
    frame = window.requestAnimationFrame(now)
  }
  const timer = window.setInterval(now, 30_000)
  document.addEventListener('visibilitychange', now)
  return {
    now,
    schedule,
    cancel,
    stop: () => {
      active = false
      cancel()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', now)
    },
  }
}

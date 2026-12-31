// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'

type LeaseState = { count: number; original: boolean }

const activeLeases = new WeakMap<WebContents, LeaseState>()

/**
 * Ref-counted bypass for Chromium background throttling on a WebContents so
 * concurrent voice/secretary call surfaces do not overwrite each other's restore state.
 */
export function acquireBackgroundThrottlingBypass(contents: WebContents | null | undefined): () => void {
  if (!contents || contents.isDestroyed()) return () => {}
  let state = activeLeases.get(contents)
  if (!state) {
    state = { count: 0, original: contents.getBackgroundThrottling() }
    activeLeases.set(contents, state)
    contents.setBackgroundThrottling(false)
  }
  state.count += 1
  let released = false
  return () => {
    if (released) return
    released = true
    const current = activeLeases.get(contents)
    if (!current || current !== state) return
    current.count -= 1
    if (current.count > 0) return
    activeLeases.delete(contents)
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(current.original)
  }
}

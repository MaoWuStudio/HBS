// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type RefObject } from 'react'
import { browserPageKey, type BrowserPageTarget } from '@shared/browser/browserPresentation'

interface Preview { key: string; revision: number; target: BrowserPageTarget }
type Listener = (url: string | null) => void

// A task may be visible in chat and the task inspector. Both share the same read.
const readers = new Map<string, Set<Listener>>()
function subscribe({ key, revision, target }: Preview, receive: Listener) {
  const listeners = readers.get(key) ?? new Set<Listener>()
  listeners.add(receive)
  if (!readers.has(key)) {
    readers.set(key, listeners)
    const next = async () => {
      if (readers.get(key) !== listeners) return
      let url: string | null = null
      try {
        const frame = await window.workbench.browserWorkbenchGetPageFrame({ target, activityKey: key })
        if (frame && browserPageKey(frame.target) === browserPageKey(target) && frame.documentRevision === revision
          && /^data:image\/(?:jpeg|png|webp);base64,/.test(frame.dataUrl)) url = frame.dataUrl
      } catch { /* A missing preview must not change browser control or fail a tool. */ }
      if (readers.get(key) !== listeners) return
      for (const listener of listeners) listener(url)
      setTimeout(() => { void next() }, 500)
    }
    void next()
  }
  return () => {
    listeners.delete(receive)
    if (!listeners.size) readers.delete(key)
  }
}

export function useBrowserActivityFrame(container: RefObject<HTMLElement | null>, source: Preview | null) {
  const [frame, setFrame] = useState<{ key: string; url: string } | null>(null)
  useEffect(() => {
    const element = container.current
    setFrame(null)
    if (!element || !source) return
    let unsubscribe: (() => void) | undefined
    let visible = typeof IntersectionObserver === 'undefined'
    function sync() {
      if (!visible || document.hidden) {
        unsubscribe?.()
        unsubscribe = undefined
        setFrame(null)
      } else if (source) {
        unsubscribe ??= subscribe(source, url => setFrame(url ? { key: source.key, url } : null))
      }
    }
    const observer = !visible ? new IntersectionObserver(entries => { visible = entries.at(-1)?.isIntersecting === true; sync() }) : null
    observer?.observe(element)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', sync)
      unsubscribe?.()
    }
    // The host key covers the target, controller, operation and document revision.
  }, [container, source?.key])
  return source && frame?.key === source.key ? frame.url : null
}
